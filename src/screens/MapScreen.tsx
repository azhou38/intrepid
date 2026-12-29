import React, { memo, useRef, useState, useMemo, useCallback, useEffect, useLayoutEffect } from 'react';
import FlagImage from '../components/FlagImage';
import { unstable_batchedUpdates, View, StyleSheet, Pressable, Text, Dimensions, Animated, Platform, TextInput, Image, Easing as RNEasing, Keyboard, ScrollView } from 'react-native';
import Reanimated, { useSharedValue, useAnimatedStyle, useAnimatedReaction, runOnJS, withTiming, Easing, interpolate as rInterpolate, Extrapolation as RExtrapolation, type SharedValue } from 'react-native-reanimated';
import Svg, { Rect, Path, Circle } from 'react-native-svg';
import { sheetPose } from '../components/Map/sheetPose';
import { PILL_OWNER, pillOwnerFor, navTargetStatus, sameNavSel, nearestLng, type NavSel } from '../utils/navTransitions';
import MapboxGL from '@rnmapbox/maps';

// Public (pk.) token — Mapbox's own public tokens are designed to ship in client bundles
// (scoped/restricted server-side, not secret), so this doesn't need the same handling as the
// sk. download token in app.config.js. Still pulled from the environment rather than hardcoded
// so it's not duplicated across dev/staging/prod and can be rotated in one place. EXPO_PUBLIC_
// vars are inlined into the JS bundle at build time by Expo's own tooling — see .env.example.
const MAPBOX_TOKEN = process.env.EXPO_PUBLIC_MAPBOX_TOKEN ?? '';
if (!MAPBOX_TOKEN && __DEV__) {
  console.warn('EXPO_PUBLIC_MAPBOX_TOKEN is not set — see .env.example. The map will fail to load tiles.');
}
MapboxGL.setAccessToken(MAPBOX_TOKEN);

// Fetch a Mapbox style and return a customized version:
//  • strip text-label symbol layers
//  • drop the style's own administrative boundary lines (we draw our own border layers as
//    map children so their color/opacity can change with the active map type — standard vs
//    satellite — without ever swapping the MapView's style, which would reload the map and
//    make the MarkerView pins disappear)
//  • fade the road network in only near destination-level zoom
// Rendering projection (mercator vs. globe) is set directly on the MapView's own
// `projection` prop below, not baked into the style JSON here — that way it applies
// uniformly whether or not this customized style has finished loading yet.
// Returns null if the style uses the newer imports-based format (layers array is empty).
async function fetchStyleNoLabels(styleId: string): Promise<string | null> {
  try {
    const res = await fetch(
      `https://api.mapbox.com/styles/v1/${styleId}?access_token=${MAPBOX_TOKEN}`,
    );
    const style = await res.json();
    const layers: any[] = style.layers ?? [];
    if (layers.length === 0) return null; // imports-based style — can't filter client-side
    style.layers = layers
      .filter((l: any) => !(l.type === 'symbol' && l.layout?.['text-field']))
      .filter((l: any) => !(l.type === 'line' && (l['source-layer'] === 'admin' || /admin/i.test(l.id ?? ''))))
      .map((l: any) => {
        // Roads: hidden at country/world zoom, smoothly fading in as the camera approaches
        // destination-level zoom (~z9.5–11). Continuous interpolate = genuine fade.
        const isRoad =
          l.type === 'line' && (l['source-layer'] === 'road' || /^(road|bridge|tunnel)-/i.test(l.id ?? ''));
        if (isRoad) {
          return {
            ...l,
            paint: {
              ...l.paint,
              'line-opacity': ['interpolate', ['linear'], ['zoom'], 8, 0, 11, 0.45],
            },
          };
        }
        return l;
      });
    return JSON.stringify(style);
  } catch {
    return null;
  }
}

interface Region {
  latitude: number;
  longitude: number;
  latitudeDelta: number;
  longitudeDelta: number;
}

function latDeltaToZoom(latDelta: number): number {
  return Math.max(0, Math.min(22, Math.log2(360 / latDelta) - 1));
}

// Web-Mercator vertical projection, normalized 0 (north pole) .. 1 (south pole). Multiply a
// difference of these by the world size in px (512·2^zoom) to get real screen pixels.
//
// Only sound at DESTINATION zooms. getDestZoomDelta feeds latDeltaToZoom to give roughly
// z≈7.4–10.7 depending on the destination's own defaultZoomSpanKm, comfortably past the ~z6
// point where Mapbox's globe has finished blending into mercator, so the
// projection really is mercator there and this is exact. It is NOT valid at the country zooms
// (z≈2–5) fitCountryDefaultView deals with — that's the whole reason that function delegates
// its sizing to Mapbox instead of solving in closed form. Don't reuse these there.
const mercY    = (lat: number) => 0.5 - Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360)) / (2 * Math.PI);
const invMercY = (y: number)   => (Math.atan(Math.exp((0.5 - y) * 2 * Math.PI)) - Math.PI / 4) * 360 / Math.PI;

// Web-Mercator projection to PAN-INVARIANT world pixels, given a horizontal scale in pixels
// per degree of longitude. `longitudeDelta` (the viewport's degree-span in longitude) is
// constant under panning at a fixed zoom — unlike `latitudeDelta`, which drifts as you pan
// north/south because Mercator compresses degrees toward the poles. Deriving the scale from
// longitude and using the conformal Mercator y (same scale for x and y locally) makes
// pairwise on-screen pixel distances between two fixed points depend ONLY on zoom, never on
// where the camera is panned — which is what keeps pin collision/promotion decisions stable
// while panning. Only pairwise differences are ever used, so no world-origin offset is needed.
function mercatorPx(lng: number, lat: number, pxPerDegLng: number): { x: number; y: number } {
  const clamped = Math.max(-85, Math.min(85, lat));
  const yDeg = (180 / Math.PI) * Math.log(Math.tan(Math.PI / 4 + (clamped * Math.PI) / 360));
  return { x: lng * pxPerDegLng, y: yDeg * pxPerDegLng };
}
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Layers, Check, X, Search, CornerUpLeft, ChevronDown } from 'lucide-react-native';
import * as Haptics from 'expo-haptics';
import * as Location from 'expo-location';
import { useStore, useVisitIndex } from '../store';
import { requestShadowSync } from '../utils/shadowSync';
import { sheetInMotion } from '../utils/sheetMotion';
import type { Destination, CountryCluster } from '../types';
import type GeoJSON from 'geojson';
import { getCountryRegion, getCountryBounds, getCountryCenter, getCountryPopularity, getCountryOutline } from '../utils/countryBounds';
import { DESTINATIONS } from '../data/destinations';
import spotDistricts from '../data/spotDistricts.json';
import districtTypes from '../data/districtTypes.json';
import { SPOTS, STANDALONE_SPOT_SPAN_KM, spotPhotoTitle, spotCountry, spotCountryCode, spotDestination, type Spot } from '../data/spots';
import DestinationSheet from '../components/Map/DestinationSheet';
import CircleFlag from '../components/CircleFlag';
import PinPhoto from '../components/Map/PinPhoto';
import { VisitToastHost } from '../components/Map/VisitToast';
import { photoSubject } from '../utils/subjectCrop';
import { computeSearchResults, computeSuggestions, SearchResultRows, toRecentSearch, type SearchResult } from '../components/Map/SearchResults';
import SpotSheet, { SPOT_SHEET_SLIDE_IN_START_MS, SPOT_SHEET_SLIDE_IN_DURATION_MS } from '../components/Map/SpotSheet';
import CountrySheet, { COUNTRY_MOUNT_SLIDE_DELAY_MS } from '../components/Map/CountrySheet';
import ExploreSheet from '../components/Map/ExploreSheet';
import { prefetchPinPhotos, pinPhotoUri, loadPinPhoto } from '../utils/pinPhotoCache';
import { pumpedTimeout, pumpTimeouts } from '../utils/pumpedTimeout';
import { thumbCache, photoCache, fetchWikiThumbnail, prefetchWikiThumbnail, HEADER_PX } from '../utils/photoCache';
import DestPinImages, { DEST_PIN_SIZE, destPinImageName, type DestPinImageSpec } from '../components/Map/DestPinImages';
import PhotoPlaceholder from '../components/Map/PhotoPlaceholder';
import { NO_PHOTO } from '../data/imageOverrides';
import SpotPhotoImages, { SPOT_PHOTO_BUBBLE, SPOT_SELECTED_RING, SPOT_SELECTED_RING_VISITED, spotPhotoImageName, type SpotPhotoImageSpec } from '../components/Map/SpotPhotoImages';
import SpotPinImages, { SPOT_MINI_PIN_UNVISITED, SPOT_MINI_PIN_VISITED } from '../components/Map/SpotPinImages';

const VISITED_COLOR  = '#10B981';
const EXPLORE_COLOR  = '#6366F1';

// Pin-plan look-ahead while the camera zooms out (see planZoom / zoomOutLead).
const PLAN_LAG_SEC = 0.6;         // assumed delay between a camera frame and the render that reacts to it
const PLAN_LEAD_MAX_ZOOM = 4;     // cap on the predicted outward travel
// A destination within this many zoom levels of its own default view is drawn on its own handoff layer (see handoffDests),
// at most HANDOFF_MAX at once.
const HANDOFF_BAND = 1.0;
const HANDOFF_MAX = 6;
// A handoff slot a destination has just left is not switched on for another one for this long (see handoffSlotFreedAtRef).
const HANDOFF_SLOT_SETTLE_MS = 300;
// Destination photo pins are a native Mapbox SymbolLayer (destPhotoSymbols): Mapbox resolves pin-vs-pin and name
// collisions itself on every rendered frame and fades symbols in and out, so pins never pile up while zooming (the
// JS plan only decides which destinations are eligible for a photo at all). false falls back to the old MarkerView pins.
const NATIVE_DEST_PINS = true;
const PIN_SIZE        = 41;  // 10% larger than 37 (which was 20% smaller than the original 46)
const PIN_BORDER      = 2;
// Disc colour a destination/spot pin shows until its photo has loaded and faded in over it. Light
// gray, not dark: on the light map a near-black disc read as heavy/broken rather than "loading".
const PIN_PLACEHOLDER_COLOR = '#E5E7EB';
const BADGE_SIZE      = 16;  // 20% smaller than the original 20
const STAMP_SIZE = 7;        // 20% smaller than the original 9

// A callback with a stable identity that always calls the latest `fn`. Used for the destination sheet's callback props:
// several of them were re-created whenever the map screen re-rendered after the camera moved (their dependencies change
// with the region/selection), and each new identity re-rendered the whole (memoized) DestinationSheet — measured at
// 355–433 ms twice right after a destination's camera flight landed.
function useStableCallback<T extends (...args: any[]) => any>(fn: T): T {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback(((...args: any[]) => ref.current(...args)) as T, []);
}

function DestPin({ dest, spotCount, isVisited, isSelected, pinState, hideLabel = false }: {
  dest: Destination;
  spotCount: number;
  isVisited: boolean;
  isSelected: boolean;
  pinState: 'photo' | 'stamp';
  // The name is hidden (its space is kept, so the pin doesn't shift and the name stays tappable) while it would
  // collide with another destination pin or label — it returns once the user zooms in far enough to clear them.
  hideLabel?: boolean;
}) {
  // The name fades out / back in (rather than snapping) as it starts or stops colliding with a neighbour.
  const labelOpacity = useRef(new Animated.Value(hideLabel ? 0 : 1)).current;
  useEffect(() => {
    Animated.timing(labelOpacity, { toValue: hideLabel ? 0 : 1, duration: 260, useNativeDriver: true }).start();
  }, [hideLabel, labelOpacity]);
  // Small pin (46px) — request a small thumbnail rather than the full-res header image,
  // so map pins load and decode quickly during pan/zoom.
  const [photoUrl, setPhotoUrl] = useState<string | null>(thumbCache.get(dest.id) ?? null);
  // True when the photo was already cached before this pin showed: it appears at once instead of
  // fading in. Otherwise the disc sits as a plain light placeholder (no emoji — a flash of the
  // category icon before every photo looked like flicker) until the photo fades in over it.
  const photoWasCachedRef = useRef(thumbCache.has(dest.id));
  useEffect(() => {
    if (thumbCache.has(dest.id)) { photoWasCachedRef.current = true; setPhotoUrl(thumbCache.get(dest.id)!); return; }
    photoWasCachedRef.current = false;
    setPhotoUrl(null);
    fetchWikiThumbnail(dest.name, 120).then(url => {
      if (url) { thumbCache.set(dest.id, url); setPhotoUrl(url); }
    });
  }, [dest.id]);

  const ringColor = isVisited ? VISITED_COLOR : 'white';

  // Stamp state — tiny dot. Selection only thickens the border (a size cue); the COLOR is
  // ringColor either way, since visited-status — not selection — is what green means here.
  // A stamp forced to green on tap for an unvisited destination previously read as "you've
  // been here" for a place you hadn't.
  if (pinState === 'stamp') {
    return (
      <View style={pinSt.stampWrap}>
        <View style={[pinSt.stamp, { borderColor: ringColor }, isSelected && { borderWidth: 2 }]} />
      </View>
    );
  }

  // Photo state — full circle with photo + label
  return (
    <View style={pinSt.wrap}>
      <View style={{ width: PIN_SIZE, height: PIN_SIZE }}>
        {/* Shadow on outer ring; overflow:hidden kept on inner clip so shadow isn't clipped on iOS.
            Ring color is ALWAYS ringColor (visited-derived) — selection must not tint an
            unvisited pin green, same reasoning as the stamp case above. */}
        <View style={[pinSt.circleShadow, { borderColor: ringColor }, isSelected && pinSt.circleSelectedGlow, isSelected && isVisited && { shadowColor: VISITED_COLOR }]}>
          <View style={pinSt.circleClip}>
            {photoUrl && (
              <PinPhoto
                instant={photoWasCachedRef.current}
                subject={photoSubject(dest.name)}
                source={{ uri: photoUrl }}
                style={StyleSheet.absoluteFill as any}
                resizeMode="cover"
              />
            )}
          </View>
        </View>
        {spotCount > 0 && isVisited && (
          <View style={[pinSt.badge, { backgroundColor: isVisited ? VISITED_COLOR : '#111827' }]}>
            <Text style={pinSt.badgeTxt} adjustsFontSizeToFit numberOfLines={1}>{spotCount}</Text>
          </View>
        )}
      </View>
      {/* Outlined label: 4 dark offset copies behind the white text trace the letter borders */}
      <Animated.View pointerEvents="none" style={[pinSt.labelWrap, { opacity: labelOpacity }]}>
        <Text style={[pinSt.label, pinSt.labelOutline, { transform: [{ translateX: -1 }, { translateY: -1 }] }]}>{dest.name}</Text>
        <Text style={[pinSt.label, pinSt.labelOutline, { transform: [{ translateX:  1 }, { translateY: -1 }] }]}>{dest.name}</Text>
        <Text style={[pinSt.label, pinSt.labelOutline, { transform: [{ translateX: -1 }, { translateY:  1 }] }]}>{dest.name}</Text>
        <Text style={[pinSt.label, pinSt.labelOutline, { transform: [{ translateX:  1 }, { translateY:  1 }] }]}>{dest.name}</Text>
        <Text style={pinSt.label}>{dest.name}</Text>
      </Animated.View>
    </View>
  );
}

const SPOT_PIN_SIZE = 28;
// Spot pin geometry for tap tests (pickSpotPinAt): from a pin's coordinate (its image's bottom edge) to its bubble, the
// photo pin's tail plus image padding (SpotPhotoImages: 10 + 2), and to a small pin's bubble centre (SpotPinImages: a 5 pt
// radius on a 4 pt tail, 1 pt padding).
const SPOT_PHOTO_TAIL = 12;
const SPOT_MINI_LIFT = 10;
const SPOT_PIN_RIM = 'rgba(0,0,0,0.22)';   // the faint dark rim around a photo spot pin
// The selected pin is the same size as any other (it used to grow to 40): selection shows in its shadow and glow instead.
const SPOT_PIN_SIZE_SELECTED = SPOT_PIN_SIZE;

const SPOT_LABEL_GAP = 6;
// A spot's name label is at most this many characters per line (spaces included). A longer name
// continues on a new line, breaking only BETWEEN words: a single word longer than this keeps its
// own line rather than being split mid-word.
const SPOT_LABEL_MAX_CHARS = 20;
const SPOT_LABEL_LINE_H = 15;
const spotLabelLinesCache = new Map<string, string[]>();
function spotLabelLines(name: string): string[] {
  const hit = spotLabelLinesCache.get(name);
  if (hit) return hit;
  const lines: string[] = [];
  let cur = '';
  for (const word of name.trim().split(/\s+/)) {
    if (!cur) cur = word;
    else if (cur.length + 1 + word.length <= SPOT_LABEL_MAX_CHARS) cur += ' ' + word;
    else { lines.push(cur); cur = word; }
  }
  if (cur) lines.push(cur);
  spotLabelLinesCache.set(name, lines);
  return lines;
}
// Position of each spot in the spots data — the popularity proxy used to decide whose name wins a crowded spot.
const SPOT_ORDER = new Map(SPOTS.map((sp, i) => [sp.id, i]));

// Spot marker — the ENTIRE thing (name label + teardrop pin) rendered inside ONE MarkerView,
// as a horizontal row. Two earlier attempts at the label failed:
//  1. Nesting it as an absolutely positioned child (`right: '100%'`) of the pin's own marker
//     fought Yoga's auto-sizing for an absolute box with no paired `left`/`width`, collapsing
//     to near-zero width and wrapping the name into a vertical stack of single words.
//  2. A SEPARATE MarkerView at the same coordinate, sized purely by its own text content —
//     this never rendered at all. (Most likely cause: unlike DestPin's own label, which sits
//     below an already-sized photo circle, this marker had nothing else establishing a
//     non-zero bounding box for the very first native measurement pass — but the true cause
//     was never conclusively isolated, since @rnmapbox/maps' MarkerView measurement isn't
//     inspectable from here.)
// This third approach avoids both failure modes: normal (non-absolute) flex-row layout, in
// the SAME marker as the pin (nesting content in one marker is the one thing already proven
// to work, for the pin itself and for DestPin). The only wrinkle is that the pin's own tip —
// not the label — must land on the true coordinate regardless of how wide the (unbounded,
// un-truncated) label renders, which requires knowing that width; onLayout measures it after
// the first frame and anchorX corrects itself from a pin-only fallback. That one-frame
// correction lands inside the existing FadePin fade-in, so it isn't visible in practice.
// Memoized: with a stable onPress (taking the spot) and a stable coordinate, a pin re-renders only when its own look
// changes — not on every camera frame, which used to push a new coordinate to every spot MarkerView natively each time.
const SpotMarker = memo(function SpotMarker({ spot, isVisited, isSelected, exiting, isSatellite, labelSide, instant, onPress }: {
  spot: Spot; isVisited: boolean; isSelected: boolean; exiting: boolean; isSatellite: boolean;
  // Which side of the pin the name sits on, or 'none' to leave it off (see spotLabelPlan).
  labelSide: 'left' | 'right' | 'none';
  instant?: boolean;
  onPress: (spot: Spot) => void;
}) {
  const coordinate = useMemo(() => [spot.coordinates.longitude, spot.coordinates.latitude] as [number, number], [spot.coordinates.longitude, spot.coordinates.latitude]);
  // The same photo file the spot's native pin is drawn from (the pin photo disk cache), so selecting a spot swaps its native
  // pin for this marker with the photo already there, instead of fetching a separate copy over the network while the
  // marker shows a grey disc.
  const [photoUrl, setPhotoUrl] = useState<string | null>(() => pinPhotoUri(spot));
  const photoWasCachedRef = useRef(!!pinPhotoUri(spot));   // see DestPin
  useEffect(() => {
    const local = pinPhotoUri(spot);
    if (local) { photoWasCachedRef.current = true; setPhotoUrl(local); return; }
    photoWasCachedRef.current = false;
    setPhotoUrl(null);
    let live = true;
    loadPinPhoto(spot).then(url => { if (url && live) setPhotoUrl(url); });
    return () => { live = false; };
  }, [spot.id]);

  // Teardrop geometry: the tail's two edges are the straight TANGENT lines from the tip to the
  // bubble's circle, so each edge meets the circle smoothly instead of kinking where a small
  // triangle used to butt against it. For a circle of radius R and a tip a distance d below
  // its centre, the tangent points sit at y = R²/d and x = ±R·√(1 − R²/d²).
  const pinR = (isSelected ? SPOT_PIN_SIZE_SELECTED : SPOT_PIN_SIZE) / 2;
  const tailL = 10;                                // how far the tip hangs below the circle (the same selected or not)
  const tipD = pinR + tailL;
  const tanY = (pinR * pinR) / tipD;
  const tanX = pinR * Math.sqrt(1 - (pinR * pinR) / (tipD * tipD));

  // Visited spots keep the green ring; unvisited ones are white — same visited-derived color
  // rule DestPin uses, just white instead of gray as the "nothing to report yet" default so
  // the pin still reads clearly against the map rather than blending into it.
  const ringColor = isVisited ? VISITED_COLOR : 'white';
  const bubbleSize = isSelected ? SPOT_PIN_SIZE_SELECTED : SPOT_PIN_SIZE;
  // The pin's tip must land on the coordinate whichever side the label is on — and while the label appears, flips
  // side or is dropped during a zoom. So the marker is JUST the pin (a constant size, constant anchor), and the label is
  // positioned absolutely beside it, outside the marker's measured box. Previously the label was part of the marker's
  // row and the anchor was computed from its measured width; when the label changed, the native marker kept its old
  // (wider) box for a frame while the anchor jumped to the pin-only centre, drawing a phantom pin beside the real one.
  const LABEL_BOX_W = 200;
  // Satellite imagery is a busy, mid-tone photo — the standard basemap's dark-text/white-halo
  // label reads poorly on it, so this flips to white text with a black halo instead. Same
  // reasoning as the destination pill/border colors elsewhere in this file also branching on
  // mapType === 'satellite'.
  const labelColor = isSatellite ? 'white' : '#111827';
  const labelHaloColor = isSatellite ? 'black' : 'white';
  // Wrapped at SPOT_LABEL_MAX_CHARS per line (words are never split) and centred vertically on the
  // bubble whatever the line count. The label stays outside the marker's own box, so it takes no
  // touches itself: a tap on it is resolved by the map's onPress against the label rects the label
  // planner already computes (see spotLabelHitRef), which opens the spot exactly like the pin.
  const labelLines = spotLabelLines(spot.name);
  const labelText = labelLines.join('\n');
  const labelH = labelLines.length * SPOT_LABEL_LINE_H;
  const labelAlign = labelSide === 'left' ? 'right' : 'left';
  const labelEl = labelSide === 'none' ? null : (
    <View
      style={[
        styles.spotPinLabelWrap,
        { width: LABEL_BOX_W, top: bubbleSize / 2 - labelH / 2 - 1.5 },
        labelSide === 'left'
          ? { right: bubbleSize + SPOT_LABEL_GAP, alignItems: 'flex-end' }
          : { left: bubbleSize + SPOT_LABEL_GAP, alignItems: 'flex-start' },
      ]}
      pointerEvents="none"
    >
      <Text style={[styles.spotPinLabel, styles.spotPinLabelOutline, { textAlign: labelAlign, color: labelHaloColor, transform: [{ translateX: -0.75 }, { translateY: -0.75 }] }]}>{labelText}</Text>
      <Text style={[styles.spotPinLabel, styles.spotPinLabelOutline, { textAlign: labelAlign, color: labelHaloColor, transform: [{ translateX: 0.75 }, { translateY: -0.75 }] }]}>{labelText}</Text>
      <Text style={[styles.spotPinLabel, styles.spotPinLabelOutline, { textAlign: labelAlign, color: labelHaloColor, transform: [{ translateX: -0.75 }, { translateY: 0.75 }] }]}>{labelText}</Text>
      <Text style={[styles.spotPinLabel, styles.spotPinLabelOutline, { textAlign: labelAlign, color: labelHaloColor, transform: [{ translateX: 0.75 }, { translateY: 0.75 }] }]}>{labelText}</Text>
      <Text style={[styles.spotPinLabel, { color: labelColor, textAlign: labelAlign }]}>{labelText}</Text>
    </View>
  );

  return (
    <MapboxGL.MarkerView
      coordinate={coordinate}
      anchor={SPOT_PIN_ANCHOR}
      // MarkerView defaults to allowOverlap={false}: Mapbox then HIDES any marker that collides
      // with another one on screen. Zooming out brings pills/photos/other spots onto the selected
      // spot, and it was being dropped by that collision pass — the "sometimes disappears while
      // zooming out" bug. Spot pins are placed deliberately, so they never take part in it.
      allowOverlap
    >
      {/* Spot pins only ever appear/disappear through the destination handoff (or the zoom
          threshold beside it), so they always take the gentler handoff fade. */}
      {/* A close that zooms out to a known view (closeFade.fast) clears them with the short close fade instead, so they're
          gone before the wider view crowds them; read when `exiting` flips, which is what re-renders this memoized pin. */}
      <FadePin exiting={exiting} instant={instant} slow={!closeFade.fast}>
        <Pressable disabled={exiting} onPress={() => onPress(spot)} hitSlop={6}>
          <View style={styles.spotMarkerRow}>
            <View style={[styles.spotPinGlow, isSelected && styles.spotPinGlowOn]}>
            <View style={[styles.spotPinWrap, isSelected && styles.spotPinWrapSelected]}>
              {/* A faint dark rim around the whole pin (bubble and tail), 1 px outside the white or green ring, so a white pin
                  keeps its edge against a pale map. */}
              <View
                pointerEvents="none"
                style={{ position: 'absolute', top: -1, left: -1, width: bubbleSize + 2, height: bubbleSize + 2, borderRadius: (bubbleSize + 2) / 2, backgroundColor: SPOT_PIN_RIM }}
              />
              <Svg
                width={pinR * 2 + 2} height={pinR * 2 + tailL + 2}
                style={{ position: 'absolute', top: -1, left: -1 }}
              >
                <Path
                  d={`M ${pinR + 1} ${pinR + 1} L ${pinR + 1 - tanX} ${pinR + 1 + tanY} L ${pinR + 1} ${pinR + 1 + tipD} L ${pinR + 1 + tanX} ${pinR + 1 + tanY} Z`}
                  fill={SPOT_PIN_RIM} stroke={SPOT_PIN_RIM} strokeWidth={2} strokeLinejoin="round"
                />
                <Path
                  d={`M ${pinR + 1} ${pinR + 1} L ${pinR + 1 - tanX} ${pinR + 1 + tanY} L ${pinR + 1} ${pinR + 1 + tipD} L ${pinR + 1 + tanX} ${pinR + 1 + tanY} Z`}
                  fill={ringColor}
                />
              </Svg>
              <View style={[styles.spotPinBubble, { width: bubbleSize, height: bubbleSize, borderRadius: bubbleSize / 2, borderColor: ringColor }]}>
                <View style={[styles.spotPinImgClip, { width: bubbleSize - 4, height: bubbleSize - 4, borderRadius: (bubbleSize - 4) / 2 }]}>
                  {!photoUrl && NO_PHOTO.has(spotPhotoTitle(spot)) && <PhotoPlaceholder icon={spot.icon} category={spot.category} size={bubbleSize - 4} />}
                  {photoUrl && (
                    <PinPhoto
                      instant={photoWasCachedRef.current}
                      subject={photoSubject(spotPhotoTitle(spot))}
                      source={{ uri: photoUrl }}
                      style={StyleSheet.absoluteFill as any}
                      resizeMode="cover"
                    />
                  )}
                </View>
              </View>
              <View style={{ height: tailL }} />
            </View>
            </View>
            {labelEl}
          </View>
        </Pressable>
      </FadePin>
    </MapboxGL.MarkerView>
  );
});
const SPOT_PIN_ANCHOR = { x: 0.5, y: 1 };

const pinSt = StyleSheet.create({
  stampWrap: { alignItems: 'center', justifyContent: 'center' },
  stamp: {
    width: STAMP_SIZE, height: STAMP_SIZE, borderRadius: STAMP_SIZE / 2,
    backgroundColor: VISITED_COLOR, borderWidth: 1.5, borderColor: 'white',
    shadowColor: '#000', shadowOpacity: 0.3, shadowRadius: 3,
    shadowOffset: { width: 0, height: 1 }, elevation: 4,
  },
  wrap:  { alignItems: 'center', width: PIN_SIZE, height: PIN_SIZE },
  // Outer ring: carries the shadow. No overflow:hidden so shadow renders on iOS.
  circleShadow: {
    width: PIN_SIZE, height: PIN_SIZE, borderRadius: PIN_SIZE / 2,
    borderWidth: PIN_BORDER, borderColor: 'white',
    backgroundColor: '#E5E7EB',
    alignItems: 'center', justifyContent: 'center',
    shadowColor: '#000', shadowOpacity: 0.55, shadowRadius: 16,
    shadowOffset: { width: 0, height: 4 }, elevation: 14,
  },
  // Selected: a white halo (green for a visited destination, set inline) in place of the dark drop shadow.
  circleSelectedGlow: {
    shadowColor: '#FFFFFF', shadowOpacity: 0.95, shadowRadius: 12,
    shadowOffset: { width: 0, height: 0 },
  },
  // Inner circle: clips photo/emoji to round shape.
  circleClip: {
    width: PIN_SIZE - PIN_BORDER * 2,
    height: PIN_SIZE - PIN_BORDER * 2,
    borderRadius: (PIN_SIZE - PIN_BORDER * 2) / 2,
    overflow: 'hidden',
    backgroundColor: PIN_PLACEHOLDER_COLOR,
    alignItems: 'center', justifyContent: 'center',
  },
  badge: {
    position: 'absolute', bottom: -3, right: -3,
    width: BADGE_SIZE, height: BADGE_SIZE, borderRadius: BADGE_SIZE / 2,
    alignItems: 'center', justifyContent: 'center',
    shadowColor: '#000', shadowOpacity: 0.2, shadowRadius: 3, elevation: 4,
  },
  badgeTxt: { fontSize: 10, fontWeight: '800', color: 'white', textAlign: 'center' },
  // Outside the marker's own box (absolute, below the circle): the marker is JUST the circle, so the circle sits exactly
  // on the coordinate (covering its stamp dot) whatever the name's length. Taps on the name are matched against the
  // planner's label rects in the map's onPress (see destLabelHitRef).
  labelWrap: { position: 'absolute', top: PIN_SIZE + 4, left: (PIN_SIZE - 90) / 2, width: 90, alignItems: 'center' },
  label: {
    fontSize: 11, fontWeight: '700',
    color: 'white', textAlign: 'center', maxWidth: 90,
    letterSpacing: 0.3,
  },
  // Absolute dark copies offset ±1px in each diagonal — traces letter outlines.
  labelOutline: {
    position: 'absolute',
    top: 0, left: 0, right: 0,
    color: 'rgba(0,0,0,0.35)',
  },
});

// ─── Pin fade in/out infrastructure ───────────────────────────────────────────
// Pins never pop in or out. Every MarkerView-based pin (country pills, destination photo
// pins) renders inside a FadePin, and additions/removals to a pin plan flow through
// useExitingItems: newly planned pins mount at opacity 0 and fade in; pins dropped from the
// plan stay mounted for PIN_EXIT_MS fading to 0, then unmount. This is what turns the
// stamp↔photo promotions and pill collision wins/losses from sudden appearance changes into
// gradual cross-fades, matching how Apple/Google Maps POI labels resolve density changes.
const PIN_FADE_IN_MS = 260;
const PIN_EXIT_MS    = 170;
// The destination ↔ spot handoff (landing on a destination's default view, or zooming back out
// of it) is one deliberate swap of the destination's pin for its spot pins, so it cross-fades
// more gently than ordinary zoom-driven pin churn — matching the stamp dots' own 300ms transition.
// See FadePin's `slow`.
const HANDOFF_FADE_MS = 170;

// Set by MapScreen while a close is zooming out to a known view: pins leaving the plan then use a short fade.
const closeFade = { fast: false };
const CLOSE_EXIT_MS = 90;
function FadePin({ exiting, instant, slow, children }: { exiting: boolean; instant?: boolean; slow?: boolean; children: React.ReactNode }) {
  // `instant`: mounts fully opaque (no fade-in) — for a duplicate that sits exactly over an
  // identical, already-visible pin, where fading in would just dim the overlap.
  const opacity = useRef(new Animated.Value(instant ? 1 : 0)).current;
  // Stable style object, so a re-render (e.g. the one that flips `exiting`) hands Animated the
  // same props shape rather than a new one to re-attach.
  const style = useMemo(() => ({ opacity }), [opacity]);
  // A LAYOUT effect, not a passive one: the fade must start in the same commit that flips
  // `exiting`. That commit re-renders this Animated.View, and under the New Architecture the
  // view's opacity can snap to a stale value at that moment until a native animation drives it
  // again. With a passive effect the fade only started once the JS thread caught up — over
  // 100ms later while the map is busy (e.g. a destination landing and handing off to its spot
  // pins) — so the pin vanished, then reappeared mid-fade: a visible flash. Layout effects run
  // synchronously with the commit, so the fade takes over the very same frame.
  // `slow`: use HANDOFF_FADE_MS both ways. Read through a ref so a later change to it (it's
  // derived per render) never restarts a fade already in progress — only `exiting` does.
  const slowRef = useRef(slow);
  slowRef.current = slow;
  useLayoutEffect(() => {
    const toValue = exiting ? 0 : 1;
    Animated.timing(opacity, {
      toValue,
      duration: slowRef.current ? HANDOFF_FADE_MS : exiting ? (closeFade.fast ? CLOSE_EXIT_MS : PIN_EXIT_MS) : PIN_FADE_IN_MS,
      useNativeDriver: true,
    }).start(({ finished }) => {
      // Native-driven animations leave the JS-side value where it started; sync the settled
      // value back so any later re-render applies the real opacity.
      if (finished) opacity.setValue(toValue);
    });
  }, [exiting, opacity]);
  return <Animated.View style={style}>{children}</Animated.View>;
}

// Tracks a keyed item list across renders, holding removed items in an "exiting" state for
// `exitMs` (PIN_EXIT_MS by default — the longest exit fade its FadePins use) so FadePin can
// animate them out before pruning. Re-added keys cancel their pending removal and simply fade
// back in.
function useExitingItems<T>(items: T[], keyOf: (t: T) => string, exitMs = PIN_EXIT_MS): { item: T; key: string; exiting: boolean }[] {
  type R = { item: T; key: string; exiting: boolean };
  const [, force] = useState(0);
  const prevRef = useRef<R[]>(items.map(item => ({ item, key: keyOf(item), exiting: false })));
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  // Derived DURING render (not in an effect that sets state): a change to the item list used to cost a render for the
  // change and a second one for the effect's setState, on a screen whose render is expensive. That doubling is what made
  // pins react late on a fast zoom. The previous array is reused when nothing changed, so memoized marker lists stay put.
  //
  // ORDER IS STABLE: every key keeps the position it already had — an item that drops out stays where it was (now
  // exiting), and only brand-new keys are appended at the end. This list feeds keyed MarkerViews, and under the New
  // Architecture reordering them makes Fabric remove and re-insert native marker views, which re-adds their Mapbox view
  // annotations — a re-added annotation stays invisible mid-camera-animation until its next update. Exiting items used to
  // be moved to the end of the list, so one commit where many markers started exiting (a destination landing: ~14 pills
  // and several photo pins at once) re-inserted still-live pins too — the selected destination's pin vanished, then
  // reappeared for its own exit fade (a flash). Marker stacking follows mount order, not list order, so nothing relies on
  // the order here.
  const itemByKey = new Map<string, T>();
  for (const item of items) itemByKey.set(keyOf(item), item);
  const next: R[] = [];
  const seen = new Set<string>();
  for (const r of prevRef.current) {
    seen.add(r.key);
    const item = itemByKey.get(r.key);
    next.push(item !== undefined ? { item, key: r.key, exiting: false } : { ...r, exiting: true });
  }
  for (const [key, item] of itemByKey) {
    if (!seen.has(key)) next.push({ item, key, exiting: false });
  }
  const prev = prevRef.current;
  const same = prev.length === next.length && prev.every((r, i) => r.key === next[i].key && r.item === next[i].item && r.exiting === next[i].exiting);
  if (!same) prevRef.current = next;
  const result = prevRef.current;

  // Timers (a side effect, so after commit): re-added keys cancel their removal; each exiting key is pruned once its
  // fade has finished.
  useEffect(() => {
    for (const r of result) {
      if (!r.exiting) {
        const t = timersRef.current.get(r.key);
        if (t) { clearTimeout(t); timersRef.current.delete(r.key); }
      } else if (!timersRef.current.has(r.key)) {
        const key = r.key;
        timersRef.current.set(key, setTimeout(() => {
          timersRef.current.delete(key);
          prevRef.current = prevRef.current.filter(c => !(c.key === key && c.exiting));
          force(n => n + 1);
        }, exitMs + 40));
      }
    }
  }, [result]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => () => { for (const t of timersRef.current.values()) clearTimeout(t); }, []);
  return result;
}

// ─── Country Marker (photo circle — world view) ───────────────────────────────
const CPIN_SIZE   = 62;
const CPIN_BORDER = 3;
const CPIN_BADGE  = 22;

function CountryPin({ cluster }: { cluster: CountryCluster }) {
  const cacheKey = `country_${cluster.countryCode}`;
  const [photoUrl, setPhotoUrl] = useState<string | null>(thumbCache.get(cacheKey) ?? null);
  useEffect(() => {
    if (thumbCache.has(cacheKey)) { setPhotoUrl(thumbCache.get(cacheKey)!); return; }
    setPhotoUrl(null);
    fetchWikiThumbnail(cluster.country, 150).then(url => {
      if (url) { thumbCache.set(cacheKey, url); setPhotoUrl(url); }
    });
  }, [cluster.countryCode, cluster.country, cacheKey]);

  const isVisited = cluster.visitedCount > 0;
  return (
    <View style={cpinSt.wrap}>
      <View style={cpinSt.circleWrap}>
        <View style={[cpinSt.circle, isVisited && cpinSt.circleVisited]}>
          {photoUrl
            ? <Image source={{ uri: photoUrl }} style={StyleSheet.absoluteFill as any} resizeMode="cover" />
            : <CircleFlag countryCode={cluster.countryCode} size={CPIN_SIZE - CPIN_BORDER * 2} />
          }
        </View>
        <View style={[cpinSt.badge, { backgroundColor: isVisited ? VISITED_COLOR : '#374151' }]}>
          <Text style={cpinSt.badgeTxt}>{cluster.count}</Text>
        </View>
      </View>
      <Text style={cpinSt.label} numberOfLines={1}>{cluster.country}</Text>
    </View>
  );
}

const cpinSt = StyleSheet.create({
  wrap:       { alignItems: 'center' },
  circleWrap: { width: CPIN_SIZE + 4, height: CPIN_SIZE + 4 },
  circle: {
    width: CPIN_SIZE, height: CPIN_SIZE, borderRadius: CPIN_SIZE / 2,
    borderWidth: CPIN_BORDER, borderColor: 'white',
    overflow: 'hidden', backgroundColor: '#D1D5DB',
    alignItems: 'center', justifyContent: 'center',
    shadowColor: '#000', shadowOpacity: 0.30, shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 }, elevation: 10,
  },
  circleVisited: { borderColor: VISITED_COLOR },
  badge: {
    position: 'absolute', bottom: 0, right: 0,
    width: CPIN_BADGE, height: CPIN_BADGE, borderRadius: CPIN_BADGE / 2,
    alignItems: 'center', justifyContent: 'center',
    shadowColor: '#000', shadowOpacity: 0.22, shadowRadius: 4, elevation: 5,
  },
  badgeTxt: { fontSize: 11, fontWeight: '800', color: 'white' },
  label: {
    marginTop: 3, fontSize: 11, fontWeight: '700', color: '#111827',
    textShadowColor: 'rgba(255,255,255,0.9)', textShadowRadius: 3,
    textShadowOffset: { width: 0, height: 0 },
  },
});



// Radius (in latitude-equivalent degrees) of each destination's own spot spread — how far
// its farthest spot sits from the destination coordinate, padded. Used to decide when the
// camera is "inside" a destination at spot zoom: within this radius, the destination's own
// marker disappears entirely (photo AND dot) and its spot pins alone represent it — the
// bottom level of the country-pill → destination-photo → spot-pin handoff hierarchy.
// Destinations with no spots get no entry and never hide (nothing to hand off to).
const DEST_SPOT_RADIUS: Record<string, number> = (() => {
  const out: Record<string, number> = {};
  for (const s of SPOTS) {
    const d = DESTINATIONS.find(dd => dd.id === s.destinationId);
    if (!d || !s.destinationId) continue;   // a standalone spot has no destination whose marker it replaces
    const dLat = s.coordinates.latitude - d.coordinates.latitude;
    const dLng = (s.coordinates.longitude - d.coordinates.longitude)
      * Math.cos((d.coordinates.latitude * Math.PI) / 180);
    const r = Math.hypot(dLat, dLng);
    if (!(s.destinationId in out) || r > out[s.destinationId]) out[s.destinationId] = r;
  }
  // Pad the spread and enforce a floor (~6km) so tight clusters still get a usable radius.
  for (const id of Object.keys(out)) out[id] = Math.max(0.055, out[id] * 1.3);
  return out;
})();

// Static grouping of every country that has destinations, with a stable pill position
// (country center, falling back to the mean of its destination coordinates). Country pills
// are derived from THIS full list rather than from the viewport-filtered visible set, so an
// unselected country's pin never blinks out at intermediate zoom levels.
interface CountryGroup {
  country: string; countryCode: string;
  latitude: number; longitude: number;
  count: number; minRank: number; destIds: string[];
}
const COUNTRY_GROUPS: CountryGroup[] = (() => {
  const map = new Map<string, { countryCode: string; lats: number[]; lngs: number[]; minRank: number; destIds: string[] }>();
  for (const d of DESTINATIONS) {
    let e = map.get(d.country);
    if (!e) { e = { countryCode: d.countryCode, lats: [], lngs: [], minRank: d.rank, destIds: [] }; map.set(d.country, e); }
    e.lats.push(d.coordinates.latitude);
    e.lngs.push(d.coordinates.longitude);
    e.destIds.push(d.id);
    if (d.rank < e.minRank) e.minRank = d.rank;
  }
  return [...map.entries()].map(([country, e]) => {
    const center = getCountryCenter(e.countryCode);
    return {
      country, countryCode: e.countryCode,
      latitude:  center?.latitude  ?? e.lats.reduce((a, b) => a + b, 0) / e.lats.length,
      longitude: center?.longitude ?? e.lngs.reduce((a, b) => a + b, 0) / e.lngs.length,
      count: e.destIds.length, minRank: e.minRank, destIds: e.destIds,
    };
  });
})();
// How far apart (in longitude) a country's OWN destinations in this dataset actually spread —
// distinct from BOUNDS' full political extent (see getCountryPillCutoffLngDelta's own
// comment for why the two can disagree badly). Built once alongside COUNTRY_GROUPS, from the
// same per-destination pass.
const DEST_LNG_SPAN_BY_COUNTRY: Record<string, number> = (() => {
  const byCountry = new Map<string, number[]>();
  for (const d of DESTINATIONS) {
    const arr = byCountry.get(d.countryCode) ?? [];
    arr.push(d.coordinates.longitude);
    byCountry.set(d.countryCode, arr);
  }
  const out: Record<string, number> = {};
  for (const [code, lngs] of byCountry) out[code] = Math.max(...lngs) - Math.min(...lngs);
  return out;
})();

// ─── Constants ────────────────────────────────────────────────────────────────
const { width: SCREEN_W_GLOBAL, height: H } = Dimensions.get('window');
// App.tsx's bottom Tab.Navigator reserves this much layout space below the map (no
// `position: absolute` on the tab bar) — matches the identical constant already duplicated
// across CountrySheet/DestinationSheet/SpotSheet/ExploreSheet for their own pillOffsetSV math.
const BOTTOM_TAB_H = Platform.OS === 'ios' ? 88 : 64;
// Mirrors the sheets' own PEEK_STRIP_H — the height of the thin bottom-screen sliver they
// leave above the tab bar. Used to work out how much map is actually visible while a sheet is
// peeking, for fitCountryDefaultView's 'full' framing.
const PEEK_STRIP_H = 90;
// Mirrors the sheets' own SNAP_CONFIG duration. When a sheet's snap re-frames the map (see
// handleSheetSnapStateChange), the camera runs for exactly this long so the two land together
// — the sheet reports its new snap on the same tick it starts its own timing, so matching the
// duration is what makes the map track the sheet rather than trail it.
const SHEET_SNAP_MS = 280;
// How long holdRegionForSlide holds the camera's position back from a tap: until the new sheet has slid in (measured, its
// slide ends 550-630 ms after the tap: the mount's render, the start delay and the slide).
const SLIDE_HOLD_MS = 620;
// How long after a sheet starts settling from a drag its React-side bookkeeping here waits (see handleSheetSnapStateChange):
// a MapScreen re-render committed while the sheet is still moving costs the sheet a frame.
const SHEET_SETTLE_MS = 400;
// Slack added on top of a programmatic camera animation's own duration before it's considered
// finished (see beginProgrammaticCameraMove), so its last camera-changed events still count as ours.
const PROGRAMMATIC_CAMERA_BUFFER_MS = 100;

// Pan-invariant zoom measure. `latitudeDelta` (the viewport's degree-span in latitude)
// DRIFTS as you pan north/south — Mercator compresses degrees toward the poles, so at a
// FIXED zoom the same view reports a smaller latitudeDelta the further from the equator you
// pan. `longitudeDelta`, by contrast, is constant at a fixed zoom no matter where you pan.
// Every zoom TIER / GATE decision (which pins show, stamp↔photo promotion, world-view
// cutoffs) must therefore key off longitudeDelta, or panning near a tier boundary silently
// flips the tier and glitches the pins. This converts a longitudeDelta into the equivalent
// latitude-delta AT THE EQUATOR, so the existing latDelta-based thresholds keep working
// unchanged while becoming pan-invariant. (Actual on-screen latDelta = this × cos(centre
// latitude); dropping that cos term is exactly what removes the pan dependence.)
const SCREEN_ASPECT = H / SCREEN_W_GLOBAL;
const panInvariantLatDelta = (longitudeDelta: number) => longitudeDelta * SCREEN_ASPECT;

// Whether the camera (centre lat/lng, span latDelta × lngDelta) has panned away from a destination's home view. With a spot
// open the camera is framed on that spot (tight, and shifted up by the sheet), which for a spot near the edge of the
// destination reads as far from the home CENTRE even though the user is well inside the destination. So while the open
// spot is still on screen (its pin within 0.6 of a screen of the centre), the camera has not been panned away; a real pan
// past that still is. Shared by the unthrottled camera-changed path and the showDestReturnPrompt memo, so they agree.
function destPannedAway(
  lat: number, lng: number, latDelta: number, lngDelta: number,
  home: { latitude: number; longitude: number; latitudeDelta: number; longitudeDelta: number },
  spot: { coordinates: { latitude: number; longitude: number } } | null,
): boolean {
  if (spot
    && Math.abs(lat - spot.coordinates.latitude) < latDelta * 0.6
    && Math.abs(lng - spot.coordinates.longitude) < lngDelta * 0.6) return false;
  return Math.abs(lat - home.latitude) > home.latitudeDelta * 0.45
    || Math.abs(lng - home.longitude) > home.longitudeDelta * 0.45;
}

// Rank-staggered photo gates (pan-invariant latDelta): rank 1 destinations get their photo pin first, at the widest
// zoom, each lower rank deeper in (see destPinPlan).
const PROMOTE_LATDELTA_BY_RANK: Record<number, number> = { 1: 24, 2: 14, 3: 9, 4: 5, 5: 2.5 };
// The Mapbox zoom at which the plan's pan-invariant latDelta (planLngDelta's 512 px convention) equals `latDelta`.
const zoomForPanLatDelta = (latDelta: number) => Math.log2((SCREEN_ASPECT * SCREEN_W_GLOBAL * 360) / (512 * latDelta));
// A gate (a rank's, or a country's cutoff) is decided at one zoom, but crossing it never adds or removes pins from the
// layer's data: Mapbox shows a symbol added to its data at once, with no fade (it skips the fade for freshly reloaded
// data), which is how gated pins used to pop in and out. A gated pin joins the layer DEST_GATE_LEAD zoom levels before
// its gate, hidden, its tier's layer turns it on with a brief fade as the camera crosses the gate (destTierStyle), and
// it leaves the data only once it has faded out again on the way back. One level gives a fast pinch out time to finish
// the fade before the pin is removed.
const DEST_GATE_LEAD = 1.0;
// Fade tiers: `r<rank>` for a rank gate (PROMOTE_LATDELTA_BY_RANK), `c<countryCode>` for a country's own cutoff (its
// pill disappears there and all its destinations become candidates at once — see destPinPlan's in-country bypass),
// '' for a pin that is not gated (selected, or its selected country's own) and is always opaque. Each tier's gate zoom:
const DEST_RANK_GATE_ZOOM: Record<string, number> = Object.fromEntries(
  Object.entries(PROMOTE_LATDELTA_BY_RANK).map(([r, l]) => [`r${r}`, zoomForPanLatDelta(l)]));
// The Mapbox zoom at which a country's pill cutoff is crossed (pillPlanLngDelta's 256 px convention).
const countryGateZoom = (cc: string) => {
  const cut = getCountryPillCutoffLngDelta(cc);
  return cut > 0 ? Math.log2((SCREEN_W_GLOBAL * 360) / (256 * cut)) : undefined;
};
let destGateZoomCache: Record<string, number> | null = null;
// Built on first use: the country cutoffs need helpers defined further down this module.
const destGateZooms = (): Record<string, number> => {
  if (destGateZoomCache) return destGateZoomCache;
  const out: Record<string, number> = { ...DEST_RANK_GATE_ZOOM };
  for (const cc of new Set(DESTINATIONS.map(d => d.countryCode))) {
    const z = countryGateZoom(cc);
    if (z !== undefined) out[`c${cc}`] = z;
  }
  // The photo plan's tiers: `z<i>` switches on at destLadder()[i] (see destPhotoPlan).
  destLadder().forEach((z, i) => { out[`z${i}`] = z; });
  return (destGateZoomCache = out);
};
// Whether a tier's pins show at camera zoom `z`: a cliff at its gate zoom ('' — not gated — always shows). The decision
// is binary so a pin never rests half-faded; only the change is animated, by the tier's own layer (destTierStyle).
const destGateOn = (tier: string, z: number) => {
  const g = tier ? destGateZooms()[tier] : undefined;
  return g === undefined || z >= g;
};
// One symbol layer per fade tier, each with a CONSTANT opacity (0 or 1) that flips when the camera crosses the tier's
// gate and is animated by Mapbox over DEST_GATE_FADE_MS. (Mapbox animates a style change only for a constant value, not
// a data-driven or zoom-interpolated one, which left pins resting half-faded between zooms.) Ordered for collisions:
// Mapbox places the TOP layer's symbols first, so tiers that switch on at wider zooms sit above later ones and a pin
// that is still hidden (it joins its layer DEST_GATE_LEAD early) can never push out one that is showing; '' is on top.
// A destination pin tier that no layer draws: where a back or close plan puts the pins its target view does not show.
const DEST_TIER_UNDRAWN = 'undrawn';
// The selected country's border highlight shows and hides at once, with no fade (also when its X is tapped: see
// highlightClosingFor).
const HL_FADE = { duration: 0, delay: 0 };
const DEST_GATE_FADE_MS = 250;
const DEST_GATE_FADE_OUT_MS = 140;
// A tier that is on fades in natively over this many zoom levels up to its gate (and out over the same band below it), on
// the camera's own zoom every frame. During a country's zoom-in (zoomInTierRef) its tiers are switched on from the tap,
// so each pin fades in as the camera itself passes its gate. At rest it is always fully shown or hidden: outside a
// zoom-in a tier is only on at or past its gate, where this reads 1.
const DEST_GATE_RAMP = 0.4;
// One layer per photo-plan tier (destPhotoPlan): bottom to top, the latest to switch on first, '' (always shown) on top.
// Pins and names are drawn without collision (the plan has already spaced them), so the order only sets which pin draws
// over which where a fading pin passes another.
const destTierOrder = (): string[] => [...destLadder().map((_, i) => `z${i}`).reverse(), ''];
const destTierStyleCache = new Map<string, any>();
// `snap`: the opacity changes at once, not animated (a handoff layer changing state while it holds no pin yet).
// A tier that is on is still hidden natively below its gate: its opacity ramps to 0 just below the gate (DEST_GATE_RAMP) on
// the camera's own zoom, evaluated every frame, so a zoom-out passing the gate fades it without waiting for destTierOn's
// render.
// That used to be the layer's min zoom, but Mapbox checks a layer's min zoom against the zoom of the TILE it draws:
// zooming out, it fills in with lower-zoom parent tiles while the new ones are built, and every gated tier was left out
// of those, so all their pins vanished mid-zoom (Blue Mountains, Jervis Bay, Canberra… zooming out from Sydney) and came
// back once the tiles caught up.
const destTierStyle = (tier: string, on: boolean, snap = false) => {
  const key = `${tier}|${on ? 1 : 0}|${snap ? 1 : 0}`;
  let st = destTierStyleCache.get(key);
  if (!st) {
    // Fading out is quicker than fading in, so pins clear out of the way on a fast zoom-out.
    const ms = snap ? 0 : on ? DEST_GATE_FADE_MS : DEST_GATE_FADE_OUT_MS;
    const gate = tier ? destGateZooms()[tier] : undefined;
    const shown = !on ? 0 : gate === undefined ? 1 : ['interpolate', ['linear'], ['zoom'], gate - DEST_GATE_RAMP, 0, gate, 1];
    st = {
      ...DEST_SYMBOL_STYLE,
      iconOpacity: shown, textOpacity: shown,
      iconOpacityTransition: { duration: ms, delay: 0 },
      textOpacityTransition: { duration: ms, delay: 0 },
    };
    destTierStyleCache.set(key, st);
  }
  return st;
};
// A tapped destination flying in (destTapPlan): its pin fades out on the camera's own zoom, evaluated every frame, across
// DEST_TAP_FADE_FROM..DEST_TAP_FADE_TO levels short of its default view, so it fades during the zoom-in itself rather than
// whenever the JS side next sees the flight's zoom. The switch to its spot pins (DEST_TAP_HANDOFF_LEAD) falls inside that.
const DEST_TAP_FADE_FROM = 1.4;
const DEST_TAP_FADE_TO = 0.6;
const destTapFadeStyleCache = new Map<number, any>();
const destTapFadeStyle = (level: number) => {
  let st = destTapFadeStyleCache.get(level);
  if (!st) {
    const shown = ['interpolate', ['linear'], ['zoom'], level - DEST_TAP_FADE_FROM, 1, level - DEST_TAP_FADE_TO, 0];
    st = { ...DEST_SYMBOL_STYLE, iconOpacity: shown, textOpacity: shown, iconOpacityTransition: { duration: 0, delay: 0 }, textOpacityTransition: { duration: 0, delay: 0 } };
    destTapFadeStyleCache.set(level, st);
  }
  return st;
};

// How many zoom levels out from a destination's settled home view counts as "zoomed out" for
// its return arrow — log2(1.6), i.e. the same 1.6× visible-span threshold this used to express
// as a latitudeDelta ratio. Measured on the camera's zoom LEVEL rather than its reported bounds:
// under projection="globe" the bounds Mapbox reports once the camera zooms out to globe scale
// aren't reliable (bounds maths is documented as unsupported on Globe — see
// fitCountryDefaultView), and near the poles, where the pole itself comes into view early,
// the latitude span they report could stay under the threshold however far the user zoomed
// out, so the arrow never appeared (e.g. Stockholm). Zoom is exact at every scale and latitude.
const DEST_ZOOMED_OUT_LEVELS = Math.log2(1.6);

// Slack for "zoomed out further than the close's target zoom" (see isZoomedOutBeyond) — just
// enough to absorb float noise in the zoom the camera reports after landing exactly on a view.
const ZOOM_EPSILON = 0.05;

const SPOT_THRESHOLD     = 0.5;
// At true world-view zoom (the same "> 50" boundary already used elsewhere to bypass
// viewport-bounds filtering, and to cap visibleRank at 1), destination stamps add visual
// noise without much value — dozens of unlabeled dots scattered across the whole globe.
// Country pins alone are enough at this zoom; stamps start appearing once the user has
// zoomed in past the world tier toward a continent/country, matching Apple Maps' behavior
// of only showing country/region-level markers at the widest zoom.
const WORLD_VIEW_LATDELTA = 50;
// The world-view zoom every "back out to the world" animation targets. latDeltaToZoom(90)
// === zoomLevel 1 — exactly the initial camera's zoom (see the Camera defaultSettings),
// where the globe's edges nearly touch the screen sides. Previously these animations used
// 120+, over-zooming out well past the app's own opening view.
const WORLD_HOME_LATDELTA = 90;
// The longitude span these two thresholds are built from — the SMALLER of the country's full
// political bounds (BOUNDS, used elsewhere as-is for fitCountryDefaultView's "show the whole
// country outline" camera fit, which should stay generous) and how far its own DESTINATIONS in
// this dataset actually spread. The two can disagree badly for a country whose populated/
// touristic area is a small corner of its full territory — Norway's political bounds reach the
// Russian border (lngSpan ~26.6°) even though its only destinations here (Bergen, the fjords)
// sit in a narrow southwest strip. That inflated a threshold meant to answer "how zoomed out do
// you need to be before Norway's own pill/stamps are relevant" far past where the pill actually
// had any chance: by the time the camera was wide enough to satisfy it, a higher-priority
// neighbor (Iceland, closer to the camera's world-zoom scale) was still in view and always won
// the pill's collision check — Norway's pill could never win a slot at ANY zoom, not just a
// suboptimal one. Falls back to the raw political span for a country with no matching
// DEST_LNG_SPAN_BY_COUNTRY entry (shouldn't happen — every COUNTRY_GROUPS entry has ≥1
// destination — but keeps this total either way).
function cappedLngSpan(countryCode: string, politicalLngSpan: number): number {
  const destSpan = DEST_LNG_SPAN_BY_COUNTRY[countryCode];
  return destSpan != null ? Math.min(politicalLngSpan, destSpan) : politicalLngSpan;
}
// Per-country stamp-visibility threshold — replaces the single global WORLD_VIEW_LATDELTA
// cutoff whenever a country/destination is selected, so a geographically wide country
// (Australia, Canada, Russia...) doesn't have its stamps blanked out just because its own
// default view naturally needs a wider longitudeDelta than a small/dense country's does.
// 1.35 roughly accounts for fitCoords' own screen-edge padding (the gap between a country's
// raw lng span and the camera's actual resulting longitudeDelta); 1.25 on top of that is the
// "slightly beyond the default view" buffer, so panning/zooming out a bit past the default
// view still shows stamps before they cut off.
function getCountryStampThreshold(countryCode: string): number {
  const bounds = getCountryBounds(countryCode);
  if (!bounds) return WORLD_VIEW_LATDELTA;
  const lngSpan = cappedLngSpan(countryCode, bounds.ne.longitude - bounds.sw.longitude);
  return panInvariantLatDelta(lngSpan * 1.35) * 1.25;
}
// A country's pill disappears once the camera is zoomed in to (or past) that country's own
// default view — at that point the user is "inside" the country and its destination pins
// are the relevant context; the pill would only duplicate what the map already shows. And
// at any wider zoom the pill always appears (unless the country is selected, or it loses a
// collision), making pill visibility a simple, predictable function of zoom per country.
// 1.35 mirrors fitCoords' screen-edge padding (raw lng span → the default view's camera
// longitudeDelta); the extra 1.1 is a small buffer so the pill doesn't flap when the camera
// rests exactly at the default view (e.g. right after deselecting the country there).
function getCountryPillCutoffLngDelta(countryCode: string): number {
  const bounds = getCountryBounds(countryCode);
  if (!bounds) return 0; // unknown bounds → never cut off
  const lngSpan = cappedLngSpan(countryCode, bounds.ne.longitude - bounds.sw.longitude);
  return lngSpan * 1.35 * 1.1;
}

type DestItem = { type: 'pin'; dest: Destination };

type MapStyleKey = 'standard' | 'satellite';
export type MapState = 'world' | 'context' | 'sheet';

const MAP_TYPES: { key: MapStyleKey; label: string }[] = [
  { key: 'standard',  label: 'Standard'  },
  { key: 'satellite', label: 'Satellite' },
];

// Module-level (not inline in JSX) so this is the SAME object reference across every
// render. Camera's `defaultSettings` was previously a fresh object literal each render —
// @rnmapbox/maps re-applies it (resetting the camera to [10,20]/zoomLevel 1) whenever the
// reference changes, which fires onCameraChanged → setRegion → re-render → a new literal →
// reset again, an infinite "Maximum update depth exceeded" loop under any state change that
// re-renders MapScreen while the camera is live (e.g. panning/zooming).
// The native destination pin: its photo image (DestPinImages) centred on the coordinate, the name hanging below it.
// Pins never overlap one another (lower symbolSortKey wins); a name that would collide is dropped while its pin stays
// (textOptional), and returns once there is room. Mapbox fades both in and out as placements change.
const DEST_SYMBOL_STYLE: any = {
  iconImage: ['get', 'img'],
  // Always drawn: destPhotoPlan already keeps pins and names apart. They still record their place (ignorePlacement off)
  // so spot names keep clear of them.
  iconAllowOverlap: true,
  iconIgnorePlacement: false,
  iconPadding: 0,
  symbolSortKey: ['get', 'sort'],
  textField: ['get', 'label'],
  textFont: ['DIN Pro Bold', 'Arial Unicode MS Bold'],
  textSize: 11,
  textLetterSpacing: 0.03,
  textMaxWidth: 8.5,
  textAnchor: 'top',
  textOffset: [0, (DEST_PIN_SIZE / 2 + 4) / 11],
  textColor: '#FFFFFF',
  textHaloColor: 'rgba(0,0,0,0.6)',
  textHaloWidth: 1.2,
  textHaloBlur: 0.4,
  textOptional: true,
  // A name hides itself where it would sit on a pin or another name placed before it, but never pushes a pin out
  // (textIgnorePlacement): as the zoom changed, a name that newly fitted knocked a neighbouring photo pin out and gave it
  // back a moment later, so pins pinballed between neighbours.
  textAllowOverlap: true,
  textIgnorePlacement: false,
  textPadding: 1,
};

// Curated order: a destination's place in src/data/destinations.ts, which breaks ties within a rank (destPhotoPlan).
const DEST_ORDER = new Map(DESTINATIONS.map((d, i) => [d.id, i]));
// The photo plan's zoom ladder (destPhotoPlan): pins and names are placed, and switch on, at these zooms. It holds every
// rank and country gate exactly, so a pin with room shows exactly where it used to, plus a half-level grid for pins and
// names that wait for room. Built on first use (the country gates need helpers defined further down).
// Photo pins (and their names) come in this many zoom levels wider than their rank or country gate.
const DEST_PHOTO_EARLY = 0.75;
let destLadderCache: number[] | null = null;
const destLadder = (): number[] => {
  if (destLadderCache) return destLadderCache;
  const zs = [...Array.from({ length: 31 }, (_, i) => 1 + i * 0.5), ...Object.values(DEST_RANK_GATE_ZOOM).map(z => z - DEST_PHOTO_EARLY)];
  for (const cc of new Set(DESTINATIONS.map(d => d.countryCode))) { const z = countryGateZoom(cc); if (z !== undefined) zs.push(z - DEST_PHOTO_EARLY); }
  zs.sort((a, b) => a - b);
  const out: number[] = [];
  for (const z of zs) {
    if (!Number.isFinite(z)) continue;
    // A grid zoom right next to a gate gives way to the gate.
    if (out.length && z - out[out.length - 1] < 0.1) { if (z % 0.5 !== 0) out[out.length - 1] = z; continue; }
    out.push(z);
  }
  return (destLadderCache = out);
};
// The zoom from which a destination may have a photo pin: its rank gate (a visited destination gets a one-rank head
// start), or its country's cutoff (where the country's pill goes), or, inside the selected country, that country's own
// view, whichever comes first.
function destEligibleZoom(d: Destination, visited: boolean, selCC: string | undefined, selCountryZoom: number): number {
  const effRank = Math.max(1, d.rank - (visited ? 1 : 0));
  const rz = DEST_RANK_GATE_ZOOM[`r${effRank}`] ?? Infinity;
  const cz = countryGateZoom(d.countryCode) ?? Infinity;
  return Math.min(Math.min(rz, cz, d.countryCode === selCC ? selCountryZoom : Infinity) - DEST_PHOTO_EARLY, destSpotPhotoFloor(d.id));
}
// A destination's photo pin is eligible no later than the first spot photo pin it would be beside: the earliest photo
// zoom (SPOT_PHOTO_ZOOM_BY_ID) of its own spots and of the standalone spots within SPOT_PHOTO_EARLY_SEPARATION_PX of it
// at that zoom, less three quarters of a level (the plan rounds up to its half-level ladder), so a destination never
// stays a dot while spots around it already show photos.
let destSpotPhotoFloorCache: Map<string, number> | null = null;
function destSpotPhotoFloor(destId: string): number {
  if (!destSpotPhotoFloorCache) {
    const floor = new Map<string, number>();
    const unit = (lng: number, lat: number) => {
      const s = Math.sin((Math.max(-85, Math.min(85, lat)) * Math.PI) / 180);
      return { x: (lng + 180) / 360, y: 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI) };
    };
    const dests = DESTINATIONS.map(d => ({ id: d.id, u: unit(d.coordinates.longitude, d.coordinates.latitude) }));
    const lower = (id: string, z: number) => floor.set(id, Math.min(floor.get(id) ?? Infinity, z - 0.75));
    for (const sp of SPOTS) {
      const z = SPOT_PHOTO_ZOOM_BY_ID[sp.id];
      if (z === undefined) continue;
      if (sp.destinationId) { lower(sp.destinationId, z); continue; }
      const u = unit(sp.coordinates.longitude, sp.coordinates.latitude), scale = 512 * Math.pow(2, z);
      for (const d of dests) if (Math.hypot((d.u.x - u.x) * scale, (d.u.y - u.y) * scale) < SPOT_PHOTO_EARLY_SEPARATION_PX) lower(d.id, z);
    }
    destSpotPhotoFloorCache = floor;
  }
  return destSpotPhotoFloorCache.get(destId) ?? Infinity;
}
// The country pills showing at zoom `z` (the same rules as MapScreen's countryPills, at that zoom), for the photo plan.
function pillsAtZoom(z: number, planCountry: { countryCode: string } | null, planDest: Destination | null): { countryCode: string; latitude: number; longitude: number }[] {
  const span = (SCREEN_W_GLOBAL * 360) / (256 * Math.pow(2, z));
  const cands = COUNTRY_GROUPS.filter(g => {
    const sel = planCountry?.countryCode === g.countryCode;
    if (!sel && planDest?.countryCode === g.countryCode) return false;
    const cutoff = getCountryPillCutoffLngDelta(g.countryCode);
    return span >= (sel ? cutoff * 1.1 : cutoff);
  }).sort((a, b) => {
    const aSel = a.countryCode === planCountry?.countryCode, bSel = b.countryCode === planCountry?.countryCode;
    if (aSel !== bSel) return aSel ? -1 : 1;
    return getCountryPopularity(a.countryCode) - getCountryPopularity(b.countryCode) || (a.countryCode < b.countryCode ? -1 : 1);
  });
  const pxPerDegLng = SCREEN_W_GLOBAL / span;
  const placed: { x: number; y: number }[] = [];
  const out: { countryCode: string; latitude: number; longitude: number }[] = [];
  for (const g of cands) {
    const p = mercatorPx(g.longitude, g.latitude, pxPerDegLng);
    if (placed.some(o => Math.abs(p.x - o.x) < 100 && Math.abs(p.y - o.y) < 30)) continue;
    placed.push(p);
    out.push({ countryCode: g.countryCode, latitude: g.latitude, longitude: g.longitude });
  }
  return out;
}
const CAMERA_DEFAULT_SETTINGS = { centerCoordinate: [10, 20] as [number, number], zoomLevel: 1 };

// Layer pill sizing — a single continuous capsule (see the JSX comment above its render
// block), so its fully-open height is a pure function of these rather than measured,
// letting the grow/shrink animation target an exact pixel value instead of an unmeasured
// 'auto'. Closed height is exactly MAP_PILL_BTN (a true circle); open height adds the
// divider + two option rows beneath it.
const CRUMB_PILL_H        = 40;   // the breadcrumb pill's height (see styles.breadcrumbPillWhite)
const CRUMB_SWAP_FADE_MS  = 200;  // the breadcrumb fading out as it was, on a new selection or an X close (see crumbFrozenRef)
const MAP_PILL_BTN        = 44;   // also the pill's fixed width throughout
const MAP_PILL_OPTION_H   = 44;
const MAP_PILL_DIVIDER_H  = StyleSheet.hairlineWidth;
const MAP_PILL_CLOSED_H   = MAP_PILL_BTN;
const MAP_PILL_OPEN_H     = MAP_PILL_BTN + MAP_PILL_DIVIDER_H
  + MAP_PILL_OPTION_H * MAP_TYPES.length + MAP_PILL_DIVIDER_H * (MAP_TYPES.length - 1);

// Small square swatches approximating each map style's actual look, in place of a generic
// icon — a light vector-style road/park/water sketch for Standard, a mottled aerial-terrain
// texture for Satellite. Both are self-contained 26×26 SVGs so no network image is needed.
function StandardSwatch({ size = 26 }: { size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 26 26">
      <Rect x={0} y={0} width={26} height={26} fill="#F1EFE9" />
      {/* Park */}
      <Rect x={2} y={2} width={9} height={8} rx={1.5} fill="#CFE3C6" />
      {/* Water */}
      <Path d="M15 26 L26 26 L26 14 Q19 16 15 22 Z" fill="#BEDCEB" />
      {/* Roads */}
      <Path d="M0 16 L26 10" stroke="#FFFFFF" strokeWidth={2} />
      <Path d="M9 0 L13 26" stroke="#FFFFFF" strokeWidth={1.6} />
    </Svg>
  );
}

function SatelliteSwatch({ size = 26 }: { size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 26 26">
      <Rect x={0} y={0} width={26} height={26} fill="#3E4A2E" />
      <Path d="M0 6 Q7 2 13 7 T26 5 L26 0 L0 0 Z" fill="#57683F" />
      <Path d="M0 26 Q6 18 14 22 T26 19 L26 26 Z" fill="#2E3A22" />
      <Circle cx={19} cy={9} r={5} fill="#6B5A3A" opacity={0.85} />
      <Path d="M2 14 Q9 11 15 15 T26 13" stroke="#8C9A6B" strokeWidth={1.4} fill="none" opacity={0.7} />
    </Svg>
  );
}


const DEST_COUNTRY_CODES = [...new Set(DESTINATIONS.map(d => d.countryCode))];

function getVisibleRank(latDelta: number): number {
  if (latDelta > 50) return 1;
  if (latDelta > 20) return 2;
  if (latDelta > 8)  return 3;
  if (latDelta > 3)  return 4;
  return 5;
}

// Degrees of latitude per km — constant (unlike longitude, which compresses toward the poles),
// so a destination's own real-world span converts to a latitude delta with no lat-dependent term.
const KM_PER_DEG_LAT = 111;

// The destination's own default-zoom span (Destination.defaultZoomSpanKm — sized per destination
// to just contain its metro area or park/nature extent, see the field's own comment), converted
// to a latitudeDelta. Replaces a single category-wide constant that put every city at the same
// zoom regardless of how large its own metro area actually is (Tokyo and Paris landed far too
// zoomed in at the same depth as a small town).
function getDestZoomDelta(dest: Pick<Destination, 'defaultZoomSpanKm'>): number {
  return dest.defaultZoomSpanKm / KM_PER_DEG_LAT;
}

// Same lookup, precomputed once by destination id — used where only a spot's destinationId is
// at hand (the live viewport spot query below), not the full Destination object.
const DEST_ZOOM_DELTA_BY_ID: Record<string, number> = (() => {
  const out: Record<string, number> = {};
  for (const d of DESTINATIONS) out[d.id] = getDestZoomDelta(d);
  // A standalone spot is keyed by its own id: it has no destination, so it is its own "parent" for the pin
  // handoff — its pin appears once the camera is at or past this span.
  for (const s of SPOTS) if (!s.destinationId) out[s.id] = STANDALONE_SPOT_SPAN_KM / KM_PER_DEG_LAT;
  return out;
})();
// The same thresholds expressed as zoom LEVELS rather than latitude deltas — camZoom (the
// camera's live zoom level) is what the destination-pin/spot-pin handoff below actually
// compares against, so the threshold needs to be in the same units.
const DEST_ZOOM_LEVEL_BY_ID: Record<string, number> = (() => {
  const out: Record<string, number> = {};
  for (const id in DEST_ZOOM_DELTA_BY_ID) out[id] = latDeltaToZoom(DEST_ZOOM_DELTA_BY_ID[id]);
  return out;
})();
// The loosest (smallest-zoom-level) of every destination's own default-zoom threshold — the
// point past which NO destination could possibly want its spot pins shown yet. Used as a coarse
// outer gate so the live spot query doesn't run at all while zoomed out further than every
// single destination's own threshold.
const MIN_DEST_ZOOM_LEVEL = Math.min(...Object.values(DEST_ZOOM_LEVEL_BY_ID));

// Whether the camera is at or past `dest`'s own default zoom — the single threshold that
// governs BOTH halves of the handoff: at or past it, `dest`'s spot pins show and its own
// destination pin hides; short of it (zoomed further out), the destination pin shows and its
// spot pins hide. ZOOM_EPSILON biases the exact boundary toward "past" (spots showing) rather
// than needing to zoom in slightly further than the destination's own landing position for its
// spot pins to actually appear — fitDestinationDefaultView lands the camera exactly AT this
// threshold, and that landing itself must already read as "past" it.
function isPastDestDefaultZoom(destId: string, camZoom: number): boolean {
  const level = DEST_ZOOM_LEVEL_BY_ID[destId];
  return level !== undefined && camZoom >= level - ZOOM_EPSILON;
}
// The key a spot's pin handoff is tracked under: its destination's id, or its own id when standalone.
const spotParentKey = (s: Spot) => s.destinationId ?? s.id;

// A standalone spot's carousel (its "near" context): the spot itself, then EVERY other spot in the same second-level
// administrative division (src/data/spotDistricts.json, from OpenStreetMap: a New Zealand district or city council area,
// a county elsewhere), destination spots included, in proximity order (proximityLoop). Labelled with the division
// ("SPOTS / Selwyn District").
// A spot with no recorded division falls back to the standalone spots within NEAR_RADIUS_KM.
const NEAR_RADIUS_KM = 40;
const NEAR_MAX_SPOTS = 10;
// Only the anchor and this many of its nearest neighbours get a full photo pin while the carousel is open (a district can
// hold dozens of spots); the rest keep their ordinary pins or dots, and each gets its pin when its card is selected.
const NEAR_PINNED_SPOTS = 12;
const SPOT_DISTRICTS = spotDistricts as Record<string, { d: string; c: string; r?: string }>;
// A division's name with its kind, so "Jurong" reads "Jurong (City)": the kind comes from OpenStreetMap and Wikidata
// (districtTypes.json). Left alone when the name already says it ("Selwyn District", "Los Angeles County").
const DISTRICT_TYPES = districtTypes as Record<string, { t?: string | null }>;
const districtLabel = (x: { c: string; d: string }) => {
  const t = DISTRICT_TYPES[`${x.c}|${x.d}`]?.t;
  return !t || new RegExp(`\\b${t.split(' ')[0]}\\b`, 'i').test(x.d) ? x.d : `${x.d} (${t})`;
};
const districtKey = (id: string) => { const x = SPOT_DISTRICTS[id]; return x ? `${x.c}|${x.d}` : null; };
const kmBetween = (a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }) => {
  const r = Math.PI / 180, dl = (b.latitude - a.latitude) * r, dn = (b.longitude - a.longitude) * r;
  const x = Math.sin(dl / 2) ** 2 + Math.cos(a.latitude * r) * Math.cos(b.latitude * r) * Math.sin(dn / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(x));
};
// The order a carousel shows its spots in: a short closed loop through them, so the cards either side of any card are
// spots close to it and swiping never jumps across the area and back (the carousel itself loops, so the last card leads
// back to the first). Built nearest-neighbour from spots[0], which stays first, then shortened by 2-opt (reversing any
// stretch whose ends cross over). A few hundred spots take a few milliseconds; results are cached by the caller.
function proximityLoop(spots: Spot[]): Spot[] {
  const n = spots.length;
  if (n < 4) return spots;
  const d = (i: number, j: number) => kmBetween(spots[i].coordinates, spots[j].coordinates);
  const dist = spots.map((_, i) => spots.map((_, j) => d(i, j)));
  const tour = [0], used = new Array(n).fill(false); used[0] = true;
  for (let k = 1; k < n; k++) {
    const last = tour[k - 1]; let best = -1;
    for (let j = 0; j < n; j++) if (!used[j] && (best < 0 || dist[last][j] < dist[last][best])) best = j;
    tour.push(best); used[best] = true;
  }
  for (let pass = 0, improved = true; improved && pass < 20; pass++) {
    improved = false;
    for (let i = 1; i < n - 1; i++) for (let j = i + 1; j < n; j++) {
      const a = tour[i - 1], b = tour[i], c = tour[j], e = tour[(j + 1) % n];
      if (dist[a][c] + dist[b][e] < dist[a][b] + dist[c][e] - 1e-9) {
        for (let x = i, y = j; x < y; x++, y--) [tour[x], tour[y]] = [tour[y], tour[x]];
        improved = true;
      }
    }
  }
  return tour.map(i => spots[i]);
}
const destCarouselCache = new Map<string, Spot[]>();
// A destination's carousel: its spots in proximity order, starting from its headline spot (the list's first).
const destCarouselSpots = (destId: string) => {
  let v = destCarouselCache.get(destId);
  if (!v) { v = proximityLoop(SPOTS.filter(s => s.destinationId === destId)); destCarouselCache.set(destId, v); }
  return v;
};
// `spots` is the carousel's (proximity) order; `nearest` the same spots by distance from the anchor, for pin priority.
type NearContext = { anchor: Spot; spots: Spot[]; nearest: Spot[]; near?: Destination; district?: string };
function nearContextFor(anchor: Spot): NearContext {
  const key = districtKey(anchor.id);
  if (key) {
    const others = SPOTS
      .filter(s => s.id !== anchor.id && districtKey(s.id) === key)
      .map(s => ({ s, km: kmBetween(anchor.coordinates, s.coordinates) }))
      .sort((a, b) => a.km - b.km)
      .map(o => o.s);
    return { anchor, spots: proximityLoop([anchor, ...others]), nearest: [anchor, ...others], district: districtLabel(SPOT_DISTRICTS[anchor.id]) };
  }
  let near: Destination | undefined, best = Infinity;
  for (const d of DESTINATIONS) {
    const km = kmBetween(anchor.coordinates, d.coordinates);
    if (km < best) { best = km; near = d; }
  }
  const others = SPOTS
    .filter(s => s.id !== anchor.id)
    .map(s => ({ s, km: kmBetween(anchor.coordinates, s.coordinates) }))
    .filter(o => !o.s.destinationId && o.km <= NEAR_RADIUS_KM)
    .sort((a, b) => a.km - b.km)
    .slice(0, NEAR_MAX_SPOTS)
    .map(o => o.s);
  return { anchor, spots: proximityLoop([anchor, ...others]), nearest: [anchor, ...others], near };
}

// Spots far from their destination's centre are revealed EARLIER than the destination's own default zoom: as soon as
// they sit far enough from the destination pin on screen not to crowd it (SPOT_EARLY_SEPARATION_PX), but never more
// than SPOT_EARLY_MAX_LEVELS zoom levels early. Otherwise zooming in on a destination left its outlying spots (often
// off-screen at its default view) invisible until the very end. The destination pin itself still hands over at its own
// default zoom; until then it and these outlying spot pins show together.
// Generous, because an early-revealed spot shows only as a small collapsed pin until its destination hands over (see
// beforeOwnZoom in the pin plan), so it no longer competes with the destination's photo pin.
const SPOT_EARLY_SEPARATION_PX = 80;
const SPOT_EARLY_MAX_LEVELS = 2.5;
// The zoom from which each spot is on the map, and the (later) zoom from which it may show its photo, both by how far the
// spot sits from its destination's pin on screen: far-out spots come early, and each at its own zoom rather than all at
// the destination's.
function earlySpotZoomTable(separationPx: number, maxLevels: number, standaloneEarlyLevels = 0): Record<string, number> {
  const out: Record<string, number> = {};
  const destById = new Map(DESTINATIONS.map(d => [d.id, d]));
  for (const sp of SPOTS) {
    const base = DEST_ZOOM_LEVEL_BY_ID[spotParentKey(sp)];
    if (base === undefined) continue;
    const d = sp.destinationId ? destById.get(sp.destinationId) : undefined;
    // A standalone spot has no destination pin to stay clear of: its small collapsed pin is on the map `standaloneEarlyLevels`
    // before its photo pin (the photo table passes 0), so zooming in never goes from nothing to a full photo pin.
    if (!d) { out[sp.id] = sp.destinationId ? base : base - standaloneEarlyLevels; continue; }
    // Separation in Web-Mercator degrees, so it converts to on-screen points at any zoom: 512 * 2^z / 360 per degree.
    const a = mercatorPx(sp.coordinates.longitude, sp.coordinates.latitude, 1);
    const b = mercatorPx(d.coordinates.longitude, d.coordinates.latitude, 1);
    const deg = Math.hypot(a.x - b.x, a.y - b.y);
    const sepZoom = deg > 0 ? Math.log2((separationPx * 360) / (512 * deg)) : Infinity;
    out[sp.id] = Math.min(base, Math.max(base - maxLevels, sepZoom));
  }
  return out;
}
// Standalone spots (Lake Coleridge, Castle Hill, Mount Hutt, Monro Beach ...) show their collapsed pin this many levels
// before their photo pin, as an outlying destination spot does; without it they went from nothing to a photo pin.
const STANDALONE_EARLY_LEVELS = 2;
const SPOT_REVEAL_ZOOM_BY_ID = earlySpotZoomTable(SPOT_EARLY_SEPARATION_PX, SPOT_EARLY_MAX_LEVELS, STANDALONE_EARLY_LEVELS);
// A revealed spot shows as a small pin until this zoom, then may take its photo (room permitting). Stricter than the
// reveal — well clear of the destination's pin, and at most SPOT_PHOTO_EARLY_MAX_LEVELS early — so the destination still
// leads at a wide view, while its outlying spots gain their photos one by one on the way in instead of all in the frame
// the destination hands over.
const SPOT_PHOTO_EARLY_SEPARATION_PX = 150;
const SPOT_PHOTO_EARLY_MAX_LEVELS = 1.5;
const SPOT_PHOTO_ZOOM_BY_ID = earlySpotZoomTable(SPOT_PHOTO_EARLY_SEPARATION_PX, SPOT_PHOTO_EARLY_MAX_LEVELS);
// At most this many spots draw as full photo pins at once; the rest of the revealed spots collapse to a small
// photo-less dot (SpotDots below) that lives exactly as long as the full pin would have — same reveal zoom, same
// viewport — so the map never loses a spot, it only stops paying for a photo MarkerView on every one of them.
const SHEET_HOLD_MAX_MS = 60;    // see holdSheetUntilCamera: the destination sheet rises while the spot sheet is still sliding away
const BACK_CAMERA_DELAY_MS = 220;   // spot back to its destination: the zoom-out starts once the spot sheet has slid away
const SHEET_HOLD_RELEASE_ZOOM = 0.6;   // see handleCameraChanged: how near its target a close's zoom-out releases the next sheet
// A spot pin tap: the zoom-in starts once the spot sheet's slide-in is ~60% through (it mounts a commit, ~0.1 s, after the
// tap). Its ease-out has covered nearly all its distance by then and only settles, so a camera move no longer stutters it;
// waiting for the very end made the zoom feel late.
const SPOT_CAMERA_DELAY_MS = 100 + SPOT_SHEET_SLIDE_IN_START_MS + Math.round(SPOT_SHEET_SLIDE_IN_DURATION_MS * 0.6);
const SHEET_SLIDE_IN_MS = 340;   // the sheets' slide-in (40 ms start delay + 280 ms) plus a frame; see afterSheetSlideIn
const PIN_IMAGE_HOLD_MS = 450;    // see pinImagesHoldUntilRef: no new pin images while a sheet slides in
const DEST_TAP_HANDOFF_LEAD = 1.0;   // see destTapPlan: how near its default zoom the camera switches a tapped destination to its spots
const SPOT_FLIGHT_MAX_MS = 6000;   // see spotFlightDestId: its safety net, should the camera never get there
const DEST_TAP_PLAN_MAX_MS = 3000;   // its safety net, should the flight never get there
const DEST_TAP_PLAN_IDLE_MAX_MS = 10000;   // how long a landed flight's plan waits for the map idle before the safety net ends it anyway
const COUNTRY_BACK_SLIDE_MS = 400;
const COUNTRY_BACK_ZOOM_MS = 700;    // "← Country": the zoom-out, from the tap (startCountryBackZoom)   // "← Country": the country sheet's slide-in, a little slower than the usual 280 ms
const CAMERA_AFTER_PINS_MIN_MS = 80;    // see runCameraAfterPins: an idle sooner than this predates the new pin data
const CAMERA_AFTER_PINS_MAX_MS = 400;
const ZOOM_IN_TIER_MAX_MS = 2500;   // zoomInTierRef's safety net, if no idle ends it
const ZOOM_IN_TIER_MIN_MS = 300;    // an idle sooner than this after the tap comes before its flight   // its safety net: the camera goes anyway
const PLAN_SPOT_DELAY_MS = 600;   // see destPhotoPlan: after the sheet's slide-in
const SPOT_PHOTO_PIN_STYLE = { iconImage: ['get', 'img'] as any, iconAnchor: 'bottom', iconAllowOverlap: true, iconIgnorePlacement: false, iconPadding: 2, symbolZOrder: 'source' };
const SPOT_MINI_PIN_STYLE = { iconImage: ['get', 'mini'] as any, iconAnchor: 'bottom', iconAllowOverlap: true, iconIgnorePlacement: true, iconPadding: 0, symbolSortKey: ['get', 'sort'] as any };
const SPOT_READY_BATCH_MS = 180;  // photo pins whose photos are ready switch together, not one map data update each
const SPOT_FADE_DATA_MS = 120;    // the fade's pins reaching the map (still transparent) before it starts
const SPOT_FADE_MS = 260;         // a photo pin fading in over its small pin
const SPOT_FADE_RESET_MS = 80;    // the fade layers turning transparent, before the next fade's pins go into them
const SPOT_FADE_SETTLE_MS = 300;  // the faded pins reaching their usual layers before the next fade resets the fade layers
// After a selection, the first fade waits (up to SPOT_GATHER_MS from its first ready pin) for the other photo pins in view
// whose photos are still on their way, so a destination's pins fade in together rather than in waves a fade cycle apart.
const SPOT_GATHER_WINDOW_MS = 4000;   // how long after a selection a fade gathers
const SPOT_GATHER_MS = 700;           // the longest a ready pin waits for the rest
const SPOT_GATHER_POLL_MS = 60;
const SPOT_PREFETCH_MS = 250;     // how often the camera's position is checked for pin photos to fetch ahead
const SPOT_PREFETCH_AHEAD = 1.5;  // zoom levels ahead of a spot's photo pin that its photo starts downloading
const MAX_SPOT_PREFETCH = 24;     // photos asked for per check
const MAX_NEW_SPOT_IMAGES = 16;   // spot pin images registered per pass (see nativeSpotPins); further passes follow a frame apart
// A standalone spot has no list to rank in; it ranks like a destination's third spot, so it neither crowds out a
// destination's headline spots nor is the first to lose its pin.
const STANDALONE_IMPORTANCE = 2;
// How important a spot is within its own destination (or STANDALONE_IMPORTANCE when standalone): its place in that destination's list, which
// is ordered by importance. Ranking pins by this spreads the full pins across destinations instead of letting whichever
// destination comes first in the data take them all.
const SPOT_IMPORTANCE = (() => {
  const seen = new Map<string, number>(), out = new Map<string, number>();
  for (const sp of SPOTS) {
    const k = spotParentKey(sp), n = seen.get(k) ?? 0;
    out.set(sp.id, sp.destinationId ? n : STANDALONE_IMPORTANCE); seen.set(k, n + 1);
  }
  return out;
})();
const SPOT_BY_ID = new Map(SPOTS.map(sp => [sp.id, sp]));
const MIN_SPOT_REVEAL_ZOOM = Math.min(...Object.values(SPOT_REVEAL_ZOOM_BY_ID));
function isSpotRevealed(sp: Spot, zoom: number): boolean {
  const level = SPOT_REVEAL_ZOOM_BY_ID[sp.id];
  return level !== undefined && zoom >= level - ZOOM_EPSILON;
}
// The spots a destination tap's landing view (destTapPlan) will show: the destination's own, and every other spot revealed at
// that zoom inside the view, with a margin. Their pin photos are fetched and their pin images made during the flight, so a
// neighbouring destination's spots land with their photos together with the tapped destination's, not a second later.
function spotsInTapView(destId: string, center: { lng: number; lat: number }, zoom: number): Spot[] {
  const world = 512 * Math.pow(2, zoom), margin = 1.2;
  const dx = (SCREEN_W_GLOBAL / 2) * margin / world, dy = (H / 2) * margin / world;
  const cx = (center.lng + 180) / 360, cy = mercY(center.lat);
  const own: Spot[] = [], others: Spot[] = [];
  for (const sp of SPOTS) {
    if (spotParentKey(sp) === destId) { own.push(sp); continue; }
    if (!isSpotRevealed(sp, zoom)) continue;
    const x = (sp.coordinates.longitude + 180) / 360, y = mercY(sp.coordinates.latitude);
    if (Math.abs(x - cx) <= dx && Math.abs(y - cy) <= dy) others.push(sp);
  }
  return [...own, ...others];   // its own first
}
// The zoom a spot's photo pin shows from: its plan zoom (spotPhotoPlan.photoAt), and never before its own photo zoom (see
// isEarly in nativeSpotPins).
const spotPhotoZoom = (id: string, planZoom: number) => Math.max(planZoom, (SPOT_PHOTO_ZOOM_BY_ID[id] ?? -Infinity) - ZOOM_EPSILON);
// The quarter-level band at or below a zoom (with the plan's own slack), the min zoom of the layer that draws it.
const spotBand = (z: number) => Math.floor((z - ZOOM_EPSILON) * 4) / 4;
// Every spot's reveal band, ascending: one small-pin layer each (spotMini-<band>).
const SPOT_REVEAL_BANDS = [...new Set(Object.values(SPOT_REVEAL_ZOOM_BY_ID).map(spotBand))].sort((a, b) => a - b);
// The area a standalone spot is framed by (it has no destination to supply one).
const standaloneSpotArea = (s: Spot) => ({ coordinates: s.coordinates, defaultZoomSpanKm: STANDALONE_SPOT_SPAN_KM });


// Returns the SAME Set/array instance as last time whenever its contents haven't changed. The
// camera reports a new zoom/position every few ms while pinching, and memos that rebuild a
// collection from it would otherwise hand every downstream memo (stamp GeoJSON, pin lists, marker
// elements) a brand-new identity each frame even when nothing actually changed — real work on the
// JS thread that showed up as pins only being reassessed once the gesture had ended.
function useStableSet(next: Set<string>): Set<string> {
  const ref = useRef(next);
  const prev = ref.current;
  if (prev !== next) {
    let same = prev.size === next.size;
    if (same) next.forEach(v => { if (!prev.has(v)) same = false; });
    if (!same) ref.current = next;
  }
  return ref.current;
}
function useStableList<T>(next: T[], key: (t: T) => string): T[] {
  const ref = useRef<{ k: string; list: T[] }>({ k: next.map(key).join('|'), list: next });
  const k = next.map(key).join('|');
  if (k !== ref.current.k) ref.current = { k, list: next };
  return ref.current.list;
}

// planDestPhotos results by selection context (country, destination, spot). The plan is a pure function of those and the
// visits, and costs tens of milliseconds on the JS thread with a few hundred destinations. A back or X close lands on a
// context planned before (the world view's is the base plan, always cached) or prewarmed while its sheet was open (see
// the prewarm in MapScreen), so the close's render looks its plan up instead of computing it while the camera moves.
// Cleared whenever the visits change, since the plan reads them.
const DEST_PLAN_CACHE = new Map<string, ReturnType<typeof planDestPhotos>>();
let destPlanCacheVisits: unknown = null;
function cachedDestPlan(planCountry: { countryCode: string } | null, planDest: Destination | null, planSpot: Spot | null,
                        visits: { isDestVisited: (id: string) => boolean }) {
  if (destPlanCacheVisits !== visits) { DEST_PLAN_CACHE.clear(); destPlanCacheVisits = visits; }
  const key = `${planCountry?.countryCode ?? ''}|${planDest?.id ?? ''}|${planSpot?.id ?? ''}`;
  let plan = DEST_PLAN_CACHE.get(key);
  if (!plan) {
    plan = planDestPhotos(planCountry, planDest, planSpot, id => visits.isDestVisited(id));
    DEST_PLAN_CACHE.set(key, plan);
    if (DEST_PLAN_CACHE.size > 16) DEST_PLAN_CACHE.delete(DEST_PLAN_CACHE.keys().next().value!);
  }
  return plan;
}

// The destination photo plan (see destPhotoPlan in MapScreen): a pure function of the selection context and visits.
function planDestPhotos(planCountry: { countryCode: string } | null, planDest: Destination | null, selectedSpot: Spot | null, isDestVisited: (id: string) => boolean) {
  const ladder = destLadder();
  const pinAt = new Map<string, number>();    // destination id -> ladder index of its photo zoom (-1: always)
  const nameAt = new Map<string, number>();   // destination id -> ladder index from which its name shows
  const priority = new Map<string, number>();
  const rankScore = (d: Destination) =>
    (planDest?.id === d.id ? -1_000_000 : 0) + (planCountry && d.countryCode === planCountry.countryCode ? -1_000 : 0) + d.rank;
  // Curated order: by rank, then by place in the destinations data (DEST_ORDER).
  const ordered = [...DESTINATIONS].sort((a, b) => rankScore(a) - rankScore(b)
    || (DEST_ORDER.get(a.id) ?? 0) - (DEST_ORDER.get(b.id) ?? 0));
  ordered.forEach((d, i) => priority.set(d.id, i));
  // Unit Web-Mercator positions (0..1 across the world); at zoom z a point is at u * 512 * 2^z on screen.
  const unit = (lng: number, lat: number) => {
    const s = Math.sin((Math.max(-85, Math.min(85, lat)) * Math.PI) / 180);
    return { x: (lng + 180) / 360, y: 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI) };
  };
  const pos = new Map(ordered.map(d => [d.id, unit(d.coordinates.longitude, d.coordinates.latitude)]));
  // Footprints at scale 1 (screen points around the point): the photo circle, and the name hanging below it.
  const R = DEST_PIN_SIZE / 2;
  const nameFoot = new Map<string, { l: number; r: number; t: number; b: number }>();
  for (const d of ordered) {
    const perLine = Math.floor(90 / 6.3);
    let lines = 1, cur = 0;
    for (const w of d.name.split(/\s+/)) {
      if (cur === 0) cur = w.length;
      else if (cur + 1 + w.length <= perLine) cur += 1 + w.length;
      else { lines++; cur = w.length; }
      while (cur > perLine) { lines++; cur -= perLine; }
    }
    const half = Math.min(90, Math.min(d.name.length, perLine) * 6.3 + 4) / 2;
    nameFoot.set(d.id, { l: -half, r: half, t: R + 3, b: R + 4 + lines * 13 + 1 });
  }
  // The selected destination's pin and name show at every zoom, so zooming out keeps it on the map. Not with one of its
  // spots selected: then the spot's pin is the one that persists, and the destination's follows the zoom rules like any
  // other (it used to stay up beside the spot at continent zoom).
  const forceDest = selectedSpot ? null : planDest;
  // Likewise the selected country's head start (its pins eligible from its own view): not with a spot selected.
  const selCC = selectedSpot ? undefined : (planCountry?.countryCode ?? planDest?.countryCode);
  const selCountryZoom = selCC ? zoomForPanLatDelta(getCountryStampThreshold(selCC)) : Infinity;
  const spotU = selectedSpot ? unit(selectedSpot.coordinates.longitude, selectedSpot.coordinates.latitude) : null;
  type Box = { l: number; r: number; t: number; b: number };
  const hit = (a: Box, b: Box) => a.l < b.r && a.r > b.l && a.t < b.b && a.b > b.t;
  const pins: string[] = [], names: string[] = [];
  // The country pills at every ladder zoom, and for each country the zooms it shows at. A pin stays up at every closer
  // zoom, but a pill can come BACK as the camera zooms in: it is dropped where a more famous neighbour's pill is within
  // 100 x 30 pt, and zooming in spreads them apart. A pin placed while its pill was dropped would then sit under it
  // (Amsterdam under the Netherlands' pill). So a pin or name must also clear every pill that shows at any closer zoom.
  const pillsByStep = ladder.map(z => pillsAtZoom(z, planCountry, planDest));
  const pillPos = new Map<string, { x: number; y: number }>();
  const pillSteps = new Map<string, number[]>();
  pillsByStep.forEach((ps, j) => ps.forEach(p => {
    if (!pillPos.has(p.countryCode)) pillPos.set(p.countryCode, unit(p.longitude, p.latitude));
    const a = pillSteps.get(p.countryCode); if (a) a.push(j); else pillSteps.set(p.countryCode, [j]);
  }));
  // Whether a box hanging off destination `id` (offsets from its point, screen points) would sit under a pill at ladder
  // step `i` or any later one. The pill box is the one used for the pills showing now: 150 x 84 pt around its point.
  const underLaterPill = (id: string, i: number, off: Box): boolean => {
    const u = pos.get(id)!;
    const s0 = 512 * Math.pow(2, ladder[i]);
    for (const [cc, pu] of pillPos) {
      // Cheap reject at the closest scale of the range, where the two are nearest in screen points.
      if (Math.abs(u.x - pu.x) * s0 >= 75 + Math.max(-off.l, off.r) || Math.abs(u.y - pu.y) * s0 >= 42 + Math.max(-off.t, off.b)) continue;
      for (const j of pillSteps.get(cc)!) {
        if (j < i) continue;
        const sj = 512 * Math.pow(2, ladder[j]);
        const dx = (pu.x - u.x) * sj, dy = (pu.y - u.y) * sj;   // pill point relative to the destination's point
        if (off.l < dx + 75 && off.r > dx - 75 && off.t < dy + 42 && off.b > dy - 42) return true;
      }
    }
    return false;
  };
  const pinOff: Box = { l: -R, r: R, t: -R, b: R };
  for (let i = 0; i < ladder.length; i++) {
    const z = ladder[i];
    const scale = 512 * Math.pow(2, z);   // Mapbox's world size in screen points (512 px tiles)
    const at = (id: string) => { const u = pos.get(id)!; return { x: u.x * scale, y: u.y * scale }; };
    const pinBox = (id: string): Box => { const p = at(id); return { l: p.x - R, r: p.x + R, t: p.y - R, b: p.y + R }; };
    const nameBox = (id: string): Box => { const p = at(id), f = nameFoot.get(id)!; return { l: p.x + f.l, r: p.x + f.r, t: p.y + f.t, b: p.y + f.b }; };
    // Pins keep clear of the pins and names already placed (a name, once shown, is never covered), the country pills
    // showing at this zoom and the selected spot.
    const pinTaken: Box[] = [...pins.map(pinBox), ...names.map(nameBox)];
    for (const p of pillsByStep[i]) {
      const u = unit(p.longitude, p.latitude), x = u.x * scale, y = u.y * scale;
      pinTaken.push({ l: x - 75, r: x + 75, t: y - 42, b: y + 42 });
    }
    if (spotU) { const x = spotU.x * scale, y = spotU.y * scale; pinTaken.push({ l: x - 75, r: x + 75, t: y - 60, b: y + 60 }); }
    for (const d of ordered) {
      if (pinAt.has(d.id)) continue;
      if (forceDest?.id === d.id) { pinAt.set(d.id, -1); pins.push(d.id); pinTaken.push(pinBox(d.id)); continue; }
      if (destEligibleZoom(d, isDestVisited(d.id), selCC, selCountryZoom) > z + ZOOM_EPSILON) continue;
      const box = pinBox(d.id);
      if (pinTaken.some(t => hit(t, box))) continue;
      if (underLaterPill(d.id, i, pinOff)) continue;
      pinAt.set(d.id, i); pins.push(d.id); pinTaken.push(box);
    }
    // Then the names of placed pins, in the same order, clear of every pin and every name already shown. A name only
    // shows while its pin can (up to the destination's own default view, where its spots take over).
    const nameTaken: Box[] = [...pins.map(pinBox), ...names.map(nameBox)];
    for (const d of ordered) {
      if (!pinAt.has(d.id) || nameAt.has(d.id)) continue;
      const level = DEST_ZOOM_LEVEL_BY_ID[d.id];
      if (level !== undefined && z >= level - ZOOM_EPSILON && forceDest?.id !== d.id) continue;
      const box = nameBox(d.id);
      if (forceDest?.id !== d.id && nameTaken.some(t => hit(t, box))) continue;
      if (forceDest?.id !== d.id) { const f = nameFoot.get(d.id)!; if (underLaterPill(d.id, i, f)) continue; }
      nameAt.set(d.id, pinAt.get(d.id)! < 0 && forceDest?.id === d.id ? -1 : i); names.push(d.id); nameTaken.push(box);
    }
  }
  const tierOf = (i: number) => (i < 0 ? '' : `z${i}`);
  const fadeTier = new Map<string, string>(), nameTier = new Map<string, string>();
  for (const [id, i] of pinAt) fadeTier.set(id, tierOf(i));
  for (const [id, i] of nameAt) nameTier.set(id, tierOf(i));
  return { pinAt, nameAt, priority, fadeTier, nameTier, pos, nameFoot, R };
}

// ── Spot photo pins and names: one zoom-only plan, as for destinations (planDestPhotos) ───────────────────────────────
// Each spot gets a PHOTO ZOOM (from which it shows its photo pin rather than its small pin) and a NAME ZOOM with a side
// (right of the pin, else left). The plan walks the zoom from wide to close over EVERY spot, never just those on screen:
// photo pins are placed in priority order (most prominent first): a spot's photo pin shows from the first half level, at or
// past its own photo zoom (SPOT_PHOTO_ZOOM_BY_ID), at which it is clear of every MORE prominent spot's photo pin and of the
// destination pins and names showing there (a destination's stop once its spots take over). Where two pins would collide
// the more prominent one gets the photo and the other stays a small pin until the zoom has spread them apart, whichever
// reached its own zoom first. A name waits, the same way, for room clear of every photo pin (at the zoom both show) and of
// the names already placed. Pins and names only spread apart zooming in, so one that shows zoomed out persists zooming in;
// nothing depends on where the camera is, so panning changes nothing. Priority (curated): visited spots, then the parent destination's rank, then the spot's place
// in its destination's list.
const SPOT_PLAN_REACH_PT = 340;   // the widest two footprints can reach toward each other (pins plus names)
function planSpotPhotos(destPlan: ReturnType<typeof planDestPhotos>, isSpotVisited: (id: string) => boolean) {
  const t0 = Date.now();
  // Curated order: visited first, then the parent destination's rank (a standalone spot counts as a rank-5 destination's),
  // then the spot's place in its destination's list (importance order; a standalone spot ranks as a third spot).
  const destRank = new Map(DESTINATIONS.map(d => [d.id, d.rank]));
  const parentRank = (sp: Spot) => (sp.destinationId ? destRank.get(sp.destinationId) ?? 5 : 5);
  const ordered = [...SPOTS].sort((a, b) => (isSpotVisited(a.id) ? 0 : 1) - (isSpotVisited(b.id) ? 0 : 1)
    || parentRank(a) - parentRank(b)
    || (SPOT_IMPORTANCE.get(a.id) ?? 0) - (SPOT_IMPORTANCE.get(b.id) ?? 0) || (SPOT_ORDER.get(a.id) ?? 0) - (SPOT_ORDER.get(b.id) ?? 0));
  const n = ordered.length;
  const sortOf = new Map(ordered.map((sp, i) => [sp.id, i]));
  const ux = new Float64Array(n), uy = new Float64Array(n), first = new Float64Array(n), nw = new Float64Array(n), nh = new Float64Array(n);
  ordered.forEach((sp, i) => {
    const lat = Math.max(-85, Math.min(85, sp.coordinates.latitude)), sn = Math.sin((lat * Math.PI) / 180);
    ux[i] = (sp.coordinates.longitude + 180) / 360; uy[i] = 0.5 - Math.log((1 + sn) / (1 - sn)) / (4 * Math.PI);
    first[i] = Math.max(4, SPOT_PHOTO_ZOOM_BY_ID[sp.id] ?? Infinity);
    const lines = spotLabelLines(sp.name);
    nw[i] = Math.max(...lines.map(l => l.length)) * 6.8 + 4; nh[i] = lines.length * 15;
  });
  // Footprints in screen points around the spot's point (the pin's tip): the teardrop pin, and a name to either side
  // (DIN Pro Bold 12 pt, 15 pt lines, centred on the pin's bubble 23 pt up, 18 pt from the point; see the photo layer).
  const PL = -SPOT_PIN_SIZE / 2 - 3, PR = SPOT_PIN_SIZE / 2 + 3, PT = -SPOT_PIN_SIZE - 14, PB = 2;
  // Placed footprints (pins and names): unit position plus a box in points.
  const ix: number[] = [], iy: number[] = [], il: number[] = [], ir: number[] = [], it: number[] = [], ib: number[] = [];
  let cell = 1, grid = new Map<number, number[]>();
  const keyOf = (x: number, y: number) => Math.floor(x / cell) * 4_194_304 + Math.floor(y / cell);
  const insert = (k: number) => { const key = keyOf(ix[k], iy[k]); const arr = grid.get(key); if (arr) arr.push(k); else grid.set(key, [k]); };
  const add = (x: number, y: number, l: number, r: number, t: number, b: number) => { ix.push(x); iy.push(y); il.push(l); ir.push(r); it.push(t); ib.push(b); insert(ix.length - 1); };
  const rebuild = (z: number) => { cell = SPOT_PLAN_REACH_PT / (512 * Math.pow(2, z)); grid = new Map(); for (let k = 0; k < ix.length; k++) insert(k); };
  const clear = (x: number, y: number, scale: number, l: number, r: number, t: number, b: number) => {
    const cx = Math.floor(x / cell), cy = Math.floor(y / cell);
    const L = x * scale + l, R = x * scale + r, T = y * scale + t, B = y * scale + b;
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
      const arr = grid.get((cx + i) * 4_194_304 + cy + j);
      if (!arr) continue;
      for (const k of arr) {
        const kx = ix[k] * scale, ky = iy[k] * scale;
        if (L < kx + ir[k] && R > kx + il[k] && T < ky + ib[k] && B > ky + it[k]) return false;
      }
    }
    return true;
  };
  // Destination pins and names showing at zoom z, near each spot.
  const dLadder = destLadder(), R0 = destPlan.R;
  const nearDests: [string, number][][] = ordered.map((_, i) => [...destPlan.pinAt].filter(([id]) => {
    const du = destPlan.pos.get(id)!; return Math.abs(du.x - ux[i]) < 0.01 && Math.abs(du.y - uy[i]) < 0.01;
  }));
  const clearOfDests = (i: number, z: number, scale: number, l: number, r: number, t: number, b: number) => {
    const L = ux[i] * scale + l, R = ux[i] * scale + r, T = uy[i] * scale + t, B = uy[i] * scale + b;
    for (const [id, pi] of nearDests[i]) {
      if (pi >= 0 && dLadder[pi] > z + ZOOM_EPSILON) continue;
      const level = DEST_ZOOM_LEVEL_BY_ID[id];
      if (level !== undefined && z >= level - ZOOM_EPSILON) continue;   // its spots have taken over
      const du = destPlan.pos.get(id)!, dx = du.x * scale, dy = du.y * scale;
      if (L < dx + R0 && R > dx - R0 && T < dy + R0 && B > dy - R0) return false;
      const ni = destPlan.nameAt.get(id), f = destPlan.nameFoot.get(id)!;
      if (ni !== undefined && (ni < 0 || dLadder[ni] <= z + ZOOM_EPSILON) && L < dx + f.r && R > dx + f.l && T < dy + f.b && B > dy + f.t) return false;
    }
    return true;
  };
  const photoAt = new Map<string, number>(), nameAt = new Map<string, { z: number; side: 'right' | 'left' }>();
  // Each spot's photo zoom (Infinity: none), and the spots holding one sorted by unit x, for neighbour searches.
  const pz = new Float64Array(n).fill(Infinity);
  const byX: number[] = [];
  // Whether a box around spot i (points, at zoom z) is clear of the photo pins of the spots `among` accepts, each tested at
  // the later of z and that pin's own photo zoom: where both show, and from there on they only spread apart.
  const clearOfPins = (i: number, z: number, l: number, r: number, t: number, b: number, among: (k: number) => boolean) => {
    const reach = (Math.max(-l, r) + (PR - PL)) / (512 * Math.pow(2, z));
    let lo = 0, hi = byX.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (ux[byX[m]] < ux[i] - reach) lo = m + 1; else hi = m; }
    for (let m = lo; m < byX.length && ux[byX[m]] <= ux[i] + reach; m++) {
      const k = byX[m];
      if (k === i || !among(k)) continue;
      const sc = 512 * Math.pow(2, Math.max(z, pz[k]));
      const dx = (ux[k] - ux[i]) * sc, dy = (uy[k] - uy[i]) * sc;
      if (l < dx + PR && r > dx + PL && t < dy + PB && b > dy + PT) return false;
    }
    return true;
  };
  const insertX = (i: number) => {
    let lo = 0, hi = byX.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (ux[byX[m]] < ux[i]) lo = m + 1; else hi = m; }
    byX.splice(lo, 0, i);
  };
  // Photo pins, most prominent first (`ordered` is in priority order, so every k < i is more prominent than i): from the
  // spot's own photo zoom, then every half level, until it is clear of the destinations and of the pins placed so far.
  for (let i = 0; i < n; i++) {
    if (!Number.isFinite(first[i])) continue;
    for (let z = first[i]; z <= 19 + 1e-9; z = Math.floor(z * 2 + 1e-9) / 2 + 0.5) {
      if (!clearOfDests(i, z, 512 * Math.pow(2, z), PL, PR, PT, PB) || !clearOfPins(i, z, PL, PR, PT, PB, k => k < i)) continue;
      pz[i] = z; photoAt.set(ordered[i].id, z); insertX(i);
      break;
    }
  }
  const tryName = (i: number, z: number, scale: number) => {
    for (const side of ['right', 'left'] as const) {
      const l = side === 'right' ? 18 : -18 - nw[i], r = side === 'right' ? 18 + nw[i] : -18, t = -23 - nh[i] / 2, b = -23 + nh[i] / 2;
      if (!clear(ux[i], uy[i], scale, l, r, t, b) || !clearOfDests(i, z, scale, l, r, t, b) || !clearOfPins(i, z, l, r, t, b, () => true)) continue;
      nameAt.set(ordered[i].id, { z, side }); add(ux[i], uy[i], l, r, t, b);
      return true;
    }
    return false;
  };
  // Names, in priority order: each tried from its spot's photo zoom, then every half level until it has room.
  const byPhoto = Array.from({ length: n }, (_, i) => i).filter(i => Number.isFinite(pz[i])).sort((a, b) => pz[a] - pz[b] || a - b);
  let next = 0;
  let unnamed: number[] = [];
  for (let g = 4; g <= 19; g += 0.5) {
    // On each half level: rebuild the grid (names placed so far) for this zoom, and retry the names still waiting.
    rebuild(g);
    const sg = 512 * Math.pow(2, g);
    const stillUnnamed: number[] = [];
    unnamed.sort((a, b) => a - b);
    for (const i of unnamed) if (!tryName(i, g, sg)) stillUnnamed.push(i);
    unnamed = stillUnnamed;
    // Then the names of the spots whose photo zoom falls in this half level, each at that zoom.
    while (next < byPhoto.length && pz[byPhoto[next]] < g + 0.5 - 1e-9) {
      const i = byPhoto[next++], z = pz[i];
      if (!tryName(i, z, 512 * Math.pow(2, z))) unnamed.push(i);
    }
  }
  if (__DEV__) console.log(`[pins] spot plan: ${photoAt.size} photo pins, ${nameAt.size} names, ${Date.now() - t0} ms`);
  return { photoAt, nameAt, sortOf };
}

// How long a breadcrumb's return arrow takes to fade in while its pill opens up to make room, and the room it takes: its
// 20 pt slot and the 6 pt gap before the name (see crumbArrow and countryCrumbLeft).
const CRUMB_ARROW_MS = 250;
const CRUMB_ARROW_SLOT = 26;
// A Pressable that takes Reanimated styles (the breadcrumb's country segment, see countryCrumbLeft).
const AnimatedPressable = Reanimated.createAnimatedComponent(Pressable);

export default function MapScreen({ onMapReady }: { onMapReady?: () => void } = {}) {
  const insets = useSafeAreaInsets();
  const cameraRef = useRef<MapboxGL.Camera>(null);
  // The camera centre's longitude as last reported by onCameraChanged (handleCameraChanged), for setCameraShortest.
  const camCenterLngRef = useRef<number | null>(null);
  // Every camera move goes through here so it takes the short way round the globe (nearestLng). A centre target is
  // aimed at its copy nearest the current centre. A bounds fit's camera is worked out natively, out of reach here, so
  // when its short way crosses the date line it flies (flyTo already takes the shortest path) instead of easing.
  const setCameraShortest = useCallback((config: Parameters<MapboxGL.Camera['setCamera']>[0]) => {
    const from = camCenterLngRef.current;
    const c = config as any;
    if (from !== null && Array.isArray(c.centerCoordinate)) {
      c.centerCoordinate = [nearestLng(c.centerCoordinate[0], from), c.centerCoordinate[1]];
    } else if (from !== null && c.bounds && c.animationMode !== 'flyTo') {
      const mid = (c.bounds.ne[0] + c.bounds.sw[0]) / 2;
      if (Math.abs(mid - from) > 180) c.animationMode = 'flyTo';
    }
    cameraRef.current?.setCamera(config);
  }, []);
  // The MapView's real rendered height (shorter than the device height — App.tsx's bottom tab
  // bar reserves its own layout space below it). Measured rather than assumed so
  // fitCountryDefaultView's bottom padding is exact on every device; see its own comment.
  const mapViewHRef = useRef(0);
  // Country framing, once resolved, is reusable: the camera the window fit lands on is a plain centre+zoom,
  // so every later visit to that country can go straight there without recomputing (and the country close
  // reads its zoom for its half-zoom step-back). Keyed by country code and stamped with the geometry it was
  // derived under, so a rotation or safe-area change invalidates it rather than replaying a stale frame.
  const countryCamCacheRef = useRef<Record<string, {
    lng: number; lat: number; zoom: number; mapH: number;
  }>>({});
  // Set while a country fit is in flight, telling handleMapIdle to capture the result.
  const countryCacheArmRef = useRef<{ code: string; key: string; at: number } | null>(null);

  const savedDestinations = useStore(s => s.savedDestinations);
  const savedSpots        = useStore(s => s.savedSpots);
  // Visited status for every spot/destination/country, derived from what's logged (utils/visitStatus).
  const visitIndex        = useVisitIndex();
  const recentSearches    = useStore(s => s.recentSearches);
  const addRecentSearch   = useStore(s => s.addRecentSearch);
  const clearRecentSearches = useStore(s => s.clearRecentSearches);
  const removeRecentSearch  = useStore(s => s.removeRecentSearch);

  // Per-destination count of individually-visited spots (presence in savedSpots, not the
  // destination's own visited flag — see saveSpotVisited: marking a spot visited also marks
  // its parent destination visited, but not every visited destination has any spots
  // individually checked off, so this can legitimately be 0 even while isVisited is true).
  // Every visited spot counts, including ones only ticked on a destination trip (see visitIndex).
  const visitedSpotCountByDest = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const sp of SPOTS) {
      if (sp.destinationId && visitIndex.isSpotVisited(sp.id)) counts[sp.destinationId] = (counts[sp.destinationId] ?? 0) + 1;
    }
    return counts;
  }, [visitIndex]);

  const [mapType,        setMapType       ] = useState<MapStyleKey>('standard');
  // A single stable base style. Satellite is layered on top as a toggleable raster (see
  // render) rather than swapping this — swapping the MapView style reloads the native map
  // and drops all MarkerView pins, which is exactly what we must avoid.
  const [baseStyle, setBaseStyle] = useState<string | null>(null);
  // The map isn't mounted until the style fetch above has settled (success or failure). It used to
  // mount on the default Light style and then swap to the fetched one; every layer's props were
  // updated during that swap, before the new style had them — "updateLayer CircleLayer.
  // destStampCircles Layer destStampCircles is not in style". The loading screen covers the wait.
  const [styleResolved, setStyleResolved] = useState(false);
  const [mapReady, setMapReady] = useState(false);
  const [mapState,       setMapState      ] = useState<MapState>('world');
  const [selectedDest, setSelectedDest] = useState<Destination | null>(null);
  // A spot selected on the map. Its parent destination stays selected underneath so the
  // country/destination breadcrumb pill remains present while the spot sheet is open.
  const [selectedSpot, setSelectedSpot] = useState<Spot | null>(null);
  const selectedSpotRef = useRef<Spot | null>(null);
  // The spot the carousel should focus when the spot sheet (re)opens. Only changes when a
  // new spot is tapped on the map — NOT while swiping the carousel — so carousel swipes
  // (which update selectedSpot) never reset the carousel position.
  const [spotFocusId, setSpotFocusId] = useState<string | null>(null);
  // Exact distance from the screen bottom to the top of the destination compact card,
  // reported live by DestinationSheet once it measures itself — lets the back-nav pill
  // reproduce the same real gap above it, rather than guessing a fixed offset that drifts
  // from whatever that card actually renders at.
  const [destCardTop,     setDestCardTop    ] = useState(164 + (Platform.OS === 'ios' ? 88 : 64));
  // A Reanimated shared value (not core Animated) — both DestinationSheet and SpotSheet
  // write to it directly and continuously (DestinationSheet from its own UI-thread reaction,
  // SpotSheet from a core-Animated listener since its slideAnim isn't a Reanimated value)
  // while open, so the pill glides in lockstep with whichever sheet is currently driving it.
  const upPillBottomSV = useSharedValue(insets.bottom + 90);
  // How far the open destination/spot sheet is toward full screen (0 at half-screen or below, 1 at full), written on the
  // UI thread by the sheet beside pillOffsetSV. The "← Parent" pill fades with it: out as the sheet slides up to full
  // screen, back in as it slides down, instead of appearing and disappearing when the snap state flips.
  const upPillFullSV = useSharedValue(0);
  // The back/close pill is shown ONLY while the open sheet is in its bottom-screen (peek)
  // state — at half/full screen the sheet itself names what's selected, so the pill is
  // redundant there. Declared here rather than next to setSheetSnapState (which writes it)
  // because upPillWrapStyle just below captures it: a `const` declared further down is still
  // in its temporal dead zone when the worklet closes over it, which surfaced as
  // "Cannot read property 'value' of undefined".
  const pillPeekSV = useSharedValue(0);
  // Which mounted sheet positions the pills (see pillOwnerFor below), and whose "← Parent" label shows (BackPillLabel).
  const pillOwnerSV = useSharedValue<number>(PILL_OWNER.none);
  // The full-screen down arrow and the half-screen X share one button and crossfade with the sheet's position as it is
  // dragged, instead of swapping when the snap settles (mapState flips only after the sheet comes to rest).
  const upPillArrowStyle = useAnimatedStyle(() => ({ opacity: rInterpolate(upPillFullSV.value, [0.35, 0.65], [0, 1], RExtrapolation.CLAMP) }));
  const upPillXStyle = useAnimatedStyle(() => ({ opacity: rInterpolate(upPillFullSV.value, [0.35, 0.65], [1, 0], RExtrapolation.CLAMP) }));
  const upPillChromeStyle = useAnimatedStyle(() => ({
    shadowOpacity: rInterpolate(upPillFullSV.value, [0.35, 0.65], [0.14, 0], RExtrapolation.CLAMP),
  }));
  const [sheetPeeking, setSheetPeeking] = useState(false);
  // 1 whenever the open sheet — country, destination or spot — is sitting at half-screen
  // ('collapsed'): forces the breadcrumb bar (Country | Destination) to hide there regardless of
  // what crumbGateStyle's other inputs say, since the sheet's own header already names the
  // selection. Without it, a return arrow that's showing (the user panned/zoomed away) kept the
  // bar up after swiping the sheet back up to half-screen, until the arrow itself was pressed.
  // Kept separate from breadcrumbAnim (which the back/X pill also reads, and must stay 1 the whole
  // time a selection is open) so hiding this bar can never also hide that pill. See
  // setSheetSnapState, which writes it, and crumbGateStyle, which reads it.
  const sheetCollapsedSV = useSharedValue(0);
  // The breadcrumb bar's own copy of pillPeekSV (1 while the sheet peeks), on the sheets' own
  // slide timing instead of the pill's quicker one — so the bar fades in step with the sheet as
  // it's swiped between half-screen and peek. See setSheetSnapState and crumbGateStyle.
  const crumbPeekSV = useSharedValue(0);
  // The breadcrumb pill's measured width (it is centred, so a long destination name widens it toward the map-type
  // selector in the top-right corner — see layersShiftStyle).
  const crumbWidthSV = useSharedValue(0);
  // 0 while a destination sheet is held back until the camera lands (destAfterCamera): the back pill then leaves with the
  // sheet that is sliding away instead of lingering as a bare X over the empty map, and returns with the destination sheet.
  const pillShownSV = useSharedValue(1);
  // Its height above the bottom as a transform from bottom: 0 (a `bottom` animated every frame of a sheet drag is a layout
  // change, which re-lays-out the screen on the UI thread each frame).
  // Which mounted sheet writes upPillBottomSV / upPillFullSV (navTransitions → pillOwnerFor; set below, next to the sheet
  // swap). During a swap that is the sheet sliding off, so the pills ride down with the sheet the user is looking at;
  // when it has gone, ownership passes to the new sheet and the pills fade in at its position (pillHandoverSV).
  // Bumped by "← Country" to start the destination sheet's slide off at the tap (DestinationSheet's leaveEarlySV).
  const destLeaveEarlySV = useSharedValue(0);
  const pillHandoverSV = useSharedValue(1);
  // During a swap: the live sheet that takes the pills over when the outgoing one finishes its slide (see handOverPills).
  const pillNextOwnerSV = useSharedValue<number>(PILL_OWNER.none);
  const upPillWrapStyle = useAnimatedStyle(() => ({ transform: [{ translateY: -upPillBottomSV.value }], opacity: pillShownSV.value * pillHandoverSV.value }));
  // Once the pills have faded in on the sheet taking them over, a few small commits re-apply their current (shown) values
  // (see shadowSync.tsx). The fade runs on the UI thread only, and the commit that mounts that sheet ("← Country" mounting
  // the country sheet) could reach the screen after it, redrawing the pills at the opacity it began with, 0: the X
  // stayed hidden over the country sheet until something else happened to redraw it.
  const syncPillsShown = useCallback(() => { requestShadowSync(); requestShadowSync(200); requestShadowSync(500); }, []);
  useAnimatedReaction(
    () => pillHandoverSV.value >= 1,
    (done, prev) => { if (done && prev === false) runOnJS(syncPillsShown)(); },
  );
  // One-shot mount hint for CountrySheet (DestinationSheet reads these only in its initial useState, so clearing them on
  // the next render doesn't affect the mounted instance) — set right before it (re)mounts so DestinationSheet's collapsed-carousel "List" button
  // can reopen it straight on the Destinations tab.
  const [countryInitialTab, setCountryInitialTab] = useState<'destinations' | undefined>(undefined);
  // Same idea again — lets swiping down from DestinationSheet's own collapsed carousel land
  // CountrySheet in its collapsed view too ('collapsed'), or its own "List view" button open
  // straight to full-screen ('full'), instead of the usual collapsed default.
  const [countryInitialSnap, setCountryInitialSnap] = useState<'peek' | 'collapsed' | 'full' | undefined>(undefined);
  // ── Back-navigation provenance ─────────────────────────────────────────────
  // Records HOW the current destination/spot was entered, so the back pill can return the
  // user to whatever context actually opened it instead of always climbing the hierarchy:
  //  · 'country'/'destination' — normal drill-down; back goes up one level (classic).
  //  · 'map'    — tapped a pin with no parent selected (free-zoomed); back just deselects
  //               and restores the pre-tap camera. No fabricated intermediate levels.
  //  · 'search' — jumped via search; back restores the pre-jump camera and view.
  // Lateral moves (carousel swipes) deliberately never touch these — browsing within a
  // level accumulates no "back debt."
  const [destOrigin, setDestOrigin] = useState<'country' | 'map' | 'search'>('country');
  const [spotOrigin, setSpotOrigin] = useState<'destination' | 'map' | 'search'>('destination');

  const [region,       setRegion      ] = useState<Region>({
    latitude: 20, longitude: 10, latitudeDelta: 180, longitudeDelta: 360,
  });
  // The camera's TRUE zoom level (from onCameraChanged/onMapIdle), updated on the same
  // throttle as `region`. Needed because `region`'s deltas are bounds-derived, and on the
  // 3D globe at wide zooms the reported bounds span most of the visible HEMISPHERE (~180°
  // of longitude), not the ~50–60° actually filling the screen — so every plan computation
  // keyed off region.longitudeDelta thought the camera was ~3× wider than what the user
  // sees, collapsing the planning px/deg scale and culling nearly every country pill as a
  // "collision" (the only-France-over-all-of-Europe bug). The camera zoom doesn't lie.
  const [camZoom, setCamZoom] = useState(0);
  // How many zoom levels the camera is expected to travel OUTWARD before the next render lands (0 when not zooming out).
  // Measured from the camera-changed events' own zoom velocity; the pin plan reads it so it decides ahead of the render lag.
  const [zoomOutLead, setZoomOutLead] = useState(0);
  const zoomSampleRef = useRef<{ z: number; t: number; v: number } | null>(null);
  // The predicted zoom-out ends once the camera stops reporting moves (see handleCameraChanged), not only at the map's
  // idle event, which comes about a second later (once tiles have drawn): until then pins were planned as if the camera
  // were still zooming out, and destination pins faded out and straight back in after it had landed.
  const zoomLeadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Always-current mirror of camZoom, for callbacks (the X/close handlers) that only read it.
  const camZoomRef = useRef(0);
  // Always-current mirror of `region`, so callbacks that only need to *read* the latest
  // region (e.g. handleMarkerPress capturing the pre-zoom view) can do so WITHOUT taking
  // `region` as a useCallback dep — which would otherwise recreate the callback on every
  // pan frame and bust the memoized marker lists that depend on it.
  const regionRef = useRef(region);
  regionRef.current = region;

  const prevRegionRef       = useRef<Region>({ latitude: 30, longitude: 10, latitudeDelta: 120, longitudeDelta: 360 });
  const lastWorldRegionRef  = useRef<Region>({ latitude: 30, longitude: 10, latitudeDelta: 120, longitudeDelta: 360 });
  const prevCountryRef      = useRef<CountryCluster | null>(null);

  const [showMapMenu, setShowMapMenu] = useState(false);
  // Drives the vertical layer-menu pill's grow/shrink animation. A plain effect watching the
  // boolean (rather than triggering the animation at each individual setShowMapMenu call
  // site — there are several: the button itself, the backdrop, search focus) so every path
  // that opens/closes the menu animates consistently.
  const mapMenuProgress = useSharedValue(0);
  useEffect(() => {
    mapMenuProgress.value = withTiming(showMapMenu ? 1 : 0, {
      duration: showMapMenu ? 240 : 180,
      easing: Easing.out(Easing.cubic),
    });
  }, [showMapMenu]);
  // The button and the options list are ONE continuous capsule, not a button with a separate
  // dropdown below it — so this animates the whole pill's own height from the closed circle
  // (MAP_PILL_CLOSED_H) to the fully open capsule (MAP_PILL_OPEN_H), with its fixed
  // borderRadius (see styles.mapPill) rounding both ends throughout regardless of height,
  // and overflow:hidden progressively revealing the option rows underneath as it grows.
  const mapPillStyle = useAnimatedStyle(() => ({
    height: MAP_PILL_CLOSED_H + mapMenuProgress.value * (MAP_PILL_OPEN_H - MAP_PILL_CLOSED_H),
  }));

  // ── Zoom / exit timers ───────────────────────────────────────────────────
  const [zoomedIntoDestination, setZoomedIntoDestination] = useState(false);
  const zoomTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastCameraTimeRef = useRef(0);
  // While the camera follows a sheet snap (handleSheetSnapStateChange's moveBy), camera frames don't update the region
  // state: each update re-rendered the whole screen and rebuilt every spot pin's map data, and those renders, one per
  // frame for the length of the move, are what made the sheet stutter between half-screen and peek, worse the more pins
  // the destination has. The move is a short pan at the same zoom, so the pins don't need re-planning on the way; the
  // map idle at its end sets the region, as does the fallback below if no idle comes.
  const regionHoldUntilRef = useRef(0);
  // A sheet sliding in or out for a selection change (a pin tap, a back): the camera's position reaches React once the slide
  // is over, as it does after a drag (sheetMotion.ts). Each camera frame re-rendered the whole screen (20-70 ms of JS, its
  // commit landing on the UI thread), which dropped frames of the slide: measured in the simulator, most of the country
  // sheet's rise on a back and a few frames of every pin tap's slide-in. The pins don't need it meanwhile: each of these
  // moves plans them for where the camera is going (the tap and back plans).
  const holdRegionForSlide = useCallback((ms: number) => {
    regionHoldUntilRef.current = Math.max(regionHoldUntilRef.current, Date.now() + ms);
  }, []);
  const regionHoldFlushRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Guards the south-limit glide-back (see handleCameraChanged) so the correction's own
  // animation frames — which briefly still report an out-of-bounds south edge while
  // easing back — don't retrigger/restart themselves mid-flight.
  const southCorrectingRef = useRef(false);
  const southCorrectingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // True while one of our own programmatic camera animations is in flight (set by
  // beginProgrammaticCameraMove, which every shared camera helper below calls just before its
  // setCamera). Programmatic moves fire camera-changed events with isGestureActive:false exactly
  // like a released user gesture does, so without this the south-limit glide-back can't tell
  // them apart: a move whose intermediate frames legitimately dip past SOUTH_LIMIT (zooming out
  // from a southern country like Australia, or zooming back IN to a destination from maximum
  // globe zoom, where the whole globe's south edge is already past the limit) would get its own
  // competing setCamera — with no zoomLevel of its own — fired mid-flight, stalling or
  // overriding the intended camera almost immediately.
  const programmaticCameraMoveRef = useRef(false);
  const programmaticCameraMoveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);



  // ── Search ────────────────────────────────────────────────────────────────
  const [searchQuery,   setSearchQuery  ] = useState('');
  const [searchFocused, setSearchFocused] = useState(false);
  const searchInputRef = useRef<TextInput>(null);
  // Tracked so the suggestions/results dropdown can cap its own height above the keyboard
  // instead of extending underneath it. iOS fires `keyboardWillShow/Hide` (pre-empting the
  // animation so the cap resizes in step with the keyboard itself); Android only has the
  // non-"will" variants.
  const [keyboardHeight, setKeyboardHeight] = useState(0);
  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const showSub = Keyboard.addListener(showEvent, e => setKeyboardHeight(e.endCoordinates.height));
    const hideSub = Keyboard.addListener(hideEvent, () => setKeyboardHeight(0));
    return () => { showSub.remove(); hideSub.remove(); };
  }, []);
  // Caps the results/suggestions dropdown so it never extends under the keyboard — its own
  // top sits at the search bar's top (insets.top+10) plus the bar's height (MAP_PILL_BTN)
  // plus the dropdown's own marginTop (8); whatever's left above the keyboard (minus a
  // little breathing room) is how tall it's allowed to get before scrolling takes over.
  const searchResultsMaxHeight = Math.max(
    120,
    H - (insets.top + 10 + MAP_PILL_BTN + 8) - keyboardHeight - 12,
  );

  // ── Country selection ─────────────────────────────────────────────────────
  const [selectedCountry, setSelectedCountry] = useState<CountryCluster | null>(null);

  // Search bar's right inset: clears the layers pill (the only pill remaining in this
  // corner now that the visited/wishlist filter pill is gone), same at every selection state.
  const searchWrapRight = 72;
  // Animates the search bar's own expand/collapse — its width grows from its collapsed
  // inset up to nearly the full screen while focused, instead of snapping instantly. This
  // has to live on a SEPARATE inner Animated.View from the outer opacity/transform wrapper
  // below (worldPillAnim/worldPillScale, which run on the native driver): mixing a
  // useNativeDriver:false value (width/right are layout properties, which the native
  // driver can't touch regardless of which animation API drives them) into the same style
  // array as native-driven values throws "Attempting to run JS driven animation on
  // animated node that has been moved to native" — RN attaches an entire view's style
  // array to one driver or the other, never both. Width (anchored to the fixed left edge)
  // rather than animating `right` directly, so the outer wrapper's own box can stay a
  // static, unanimated left:12/right:12 — full width at all times — with this inner value
  // only ever affecting this one child's own layout box, not the outer's.
  const searchCollapsedWidth = SCREEN_W_GLOBAL - 12 - searchWrapRight;
  const searchExpandedWidth  = SCREEN_W_GLOBAL - 24;
  const searchWidthAnim = useRef(new Animated.Value(searchCollapsedWidth)).current;
  const searchFromSheetRef = useRef(false);
  // Where the Explore sheet is (shared snap vocabulary), from its own reports.
  const exploreSnapRef = useRef<'peek' | 'collapsed' | 'full'>('peek');
  // True from a spot's "‹ Destination" back until its zoom-out reaches the destination's view. Mounting a sheet during a
  // zoom-out (the destination sheet is a few hundred ms of render, on the UI thread the map draws on) froze the camera
  // animation, so the map jumped from the zoomed-in view to the zoomed-out one with no frames between. (The Explore sheet
  // no longer mounts on a close at all: it stays mounted, hidden, behind a selection.)
  const [destAfterCamera, setDestAfterCamera] = useState(false);
  useEffect(() => {
    pillShownSV.value = destAfterCamera ? withTiming(0, { duration: 150 }) : 1;
  }, [destAfterCamera]);
  const destAfterCameraRef = useRef(false);
  const sheetAfterCameraTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const releaseSheetsAfterCamera = useCallback(() => {
    if (sheetAfterCameraTimerRef.current) { clearTimeout(sheetAfterCameraTimerRef.current); sheetAfterCameraTimerRef.current = null; }
    sheetAfterCameraZoomRef.current = null;
    if (destAfterCameraRef.current) { destAfterCameraRef.current = false; setDestAfterCamera(false); }
  }, []);
  // Hold that sheet back until the camera reaches `targetZoom` (handleCameraChanged), the end of the zoom-out. Waiting for
  // the map's idle event instead held it back about a second, since idle only comes once the new tiles have drawn. The
  // timer is only a safety net for a move that never gets there (interrupted by a gesture, say).
  const sheetAfterCameraZoomRef = useRef<number | null>(null);
  const holdSheetUntilCamera = useCallback((durationMs: number, targetZoom: number) => {
    destAfterCameraRef.current = true; setDestAfterCamera(true);
    sheetAfterCameraZoomRef.current = targetZoom;
    if (sheetAfterCameraTimerRef.current) clearTimeout(sheetAfterCameraTimerRef.current);
    // Only a moment (SHEET_HOLD_MAX_MS), so the destination sheet rises while the spot sheet is still sliding away: waiting for the zoom-out itself left the
    // map with no sheet for a noticeable moment.
    sheetAfterCameraTimerRef.current = setTimeout(releaseSheetsAfterCamera, Math.min(durationMs + 300, SHEET_HOLD_MAX_MS));
  }, [releaseSheetsAfterCamera]);
  // The bar's width and the layers pill swap instantly — no animation. Animating them (the bar
  // widening while the pill faded out) read as the two shapes merging into each other.
  // Layout effect: applied in the same commit as the focus change, not once the (heavy) screen's
  // passive effects get round to it.
  useLayoutEffect(() => {
    searchWidthAnim.setValue(searchFocused ? searchExpandedWidth : searchCollapsedWidth);
  }, [searchFocused, searchCollapsedWidth, searchExpandedWidth]);

  // Hides the layers pill while the search bar is focused, since the expanded search bar (see
  // its own right-inset override) occupies the same top-right corner it normally does.
  // pointerEvents is toggled directly off searchFocused as well.
  const layersPillFadeStyle = useAnimatedStyle(() => ({
    opacity: searchFocused ? 0 : 1,
  }), [searchFocused]);

  // Solid white behind the focused search interface, hiding the map. This alone still fades
  // (map ↔ white) — it doesn't touch the bar or pill — except when opened from the Explore
  // sheet, whose own white/gray surface is already up: there it's instant to avoid a flash of map.
  const searchFocusProgress = useSharedValue(0);
  // Layout effect, like the width above — the backdrop starts fading with the commit itself.
  useLayoutEffect(() => {
    if (searchFocused && searchFromSheetRef.current) {
      searchFocusProgress.value = 1;
      return;
    }
    if (!searchFocused) searchFromSheetRef.current = false;
    searchFocusProgress.value = withTiming(searchFocused ? 1 : 0, {
      duration: 200,
      easing: Easing.out(Easing.cubic),
    });
  }, [searchFocused]);
  const searchBackdropStyle = useAnimatedStyle(() => ({
    opacity: searchFocusProgress.value,
  }));
  // Closing search from its X or the white backdrop. Everything visible about the close — the
  // backdrop fade, the bar back to its collapsed width, the X and results dropdown going away —
  // happens in the one commit that clears searchFocused (the width and fade via the layout effects
  // above), so no frame shows half of it. An earlier version started the fade and width change
  // imperatively before that commit, which showed one frame of the narrowed bar with the X still
  // in it, pushed left. The Explore sheet stays mounted through search (hidden: see its `searching`), so
  // the same commit shows it again where it was, with nothing to build.
  const closeSearch = useCallback(() => {
    searchFromSheetRef.current = false;
    searchInputRef.current?.blur();
    setSearchFocused(false);
    setSearchQuery('');
  }, []);
  // True only after the zoom animation into a country completes, so pins don't flash
  // during the animation (when region.latitudeDelta is still at world-view level).
  const selectedCountryRef   = useRef<CountryCluster | null>(null);
  // Mirrors selectedDest as a ref so handleMapIdle can read it without stale closure issues
  const selectedDestRef      = useRef<Destination | null>(null);
  // The settled camera region when a country view first stabilises — "Return" only shows after this is captured
  const [countryHomeRegion, setCountryHomeRegion] = useState<Region | null>(null);
  const countryHomeRegionRef = useRef<Region | null>(null);
  const [destHomeRegion, setDestHomeRegion] = useState<Region | null>(null);
  const destHomeRegionRef = useRef<Region | null>(null);
  // Camera zoom level at the moment destHomeRegion was captured (always set alongside it in
  // handleMapIdle) — the "zoomed out" half of the return-arrow check measures against this.
  // See DEST_ZOOMED_OUT_LEVELS.
  const destHomeZoomRef = useRef(0);
  // Suppresses the "return to destination" arrow for the duration of the initial fly-to a
  // freshly-selected destination, and gates when destHomeRegion is allowed to be captured —
  // see the set-site comment in handleMarkerPress for the full reasoning.
  const suppressDestReturnPromptRef = useRef(false);
  const suppressDestReturnPromptTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // True once the user has started a gesture (pan/pinch) WHILE the initial fly-to a
  // freshly-selected destination was still in flight — i.e. they interrupted it. The next
  // onMapIdle after that reflects wherever THEIR gesture ended, not the destination's real
  // home, so it must not be captured as destHomeRegion.
  const destFlightInterruptedRef = useRef(false);
  // Suppresses handleCameraChanged's gesture-derived side effects (specifically the
  // peek-on-pan push below) for the duration of a programmatic re-center that ISN'T tied to
  // a fresh selection — e.g. tapping the breadcrumb's "return to destination" arrow while
  // the sheet is already peeking. Mirrors the same suppression pattern already used for
  // other programmatic camera moves in this file (suppressDestReturnPromptRef,
  // programmaticCameraMoveRef) — native camera-changed events fire throughout ANY animated
  // setCamera call, programmatic or not, and without this guard they can race ahead of/
  // interfere with gesture-state bookkeeping that assumes only real user gestures move the
  // camera, an interference already documented as a known risk elsewhere in this file.
  const suppressPeekPushRef = useRef(false);
  const suppressPeekPushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Set while a snap change is a CONSEQUENCE of a map gesture rather than the user dragging
  // the sheet — see handleSheetSnapStateChange, which re-frames the country to match the new
  // snap and must not do so when the user is the one moving the map.
  const suppressFrameSyncRef = useRef(false);
  const suppressFrameSyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastCountryPressRef  = useRef(0);
  const lastMenuOpenRef      = useRef(0);
  // Bumped to imperatively collapse whichever sheet (country/destination) is currently
  // full-screen — driven by the back pill's down-arrow, which replaces the usual "back a
  // level" arrow while a sheet is full-screen.
  // Date.now() of the latest camera event of a live map gesture — handed to every sheet so a finger
  // resting on a sheet's strip during a map pinch can't be read as a swipe of the sheet.
  const mapGestureAtSV = useSharedValue(0);
  const mapGestureStampRef = useRef(0);
  const [collapseSheetSignal, setCollapseSheetSignal] = useState(0);
  // Mirrors whichever of DestinationSheet/SpotSheet is currently open, via their shared
  // onSnapStateChange prop — read inside handleCameraChanged (a gesture callback) to decide
  // whether a map pan/zoom should auto-peek the sheet, without needing that callback to
  // depend on (and re-create itself around) React state.
  const sheetSnapStateRef = useRef<'peek' | 'collapsed' | 'full'>('collapsed');
  // Every write to sheetSnapStateRef goes through this so pillPeekSV (the back/X pill) and
  // crumbPeekSV/sheetCollapsedSV (the breadcrumb's visibility gate, see crumbGateStyle) can
  // never desync from the sheet.
  // The ref is set both reactively (onSnapStateChange) and synchronously at each site that
  // mounts/resets a sheet, and missing any one of those would strand the breadcrumb.
  // deferReact: the React state (a MapScreen re-render) follows once the sheet has settled; see SHEET_SETTLE_MS.
  const setSheetSnapState = useCallback((state: 'peek' | 'collapsed' | 'full', deferReact = false) => {
    sheetSnapStateRef.current = state;
    const peeking = state === 'peek';
    if (deferReact) setTimeout(() => setSheetPeeking(sheetSnapStateRef.current === 'peek'), SHEET_SETTLE_MS);
    else setSheetPeeking(peeking);
    pillPeekSV.value = withTiming(peeking ? 1 : 0, {
      duration: peeking ? 220 : 160,
      easing: Easing.out(Easing.quad),
    });
    // The breadcrumb bar's two inputs fade over the sheets' own slide (SHEET_SNAP_MS, with their
    // SNAP_CONFIG easing), in both directions, so the bar fades in step with any sheet — spot
    // sheets included — as it's swiped between half-screen and peek.
    const crumbFade = { duration: SHEET_SNAP_MS, easing: Easing.out(Easing.cubic) };
    crumbPeekSV.value = withTiming(peeking ? 1 : 0, crumbFade);
    // Half-screen and full-screen are both "the sheet names the selection", so this stays 1 across a swipe between
    // them. Keyed to 'collapsed' alone it ramped 1→0→1 on every half↔full swipe, and any return-prompt value still
    // above zero showed through the bar for the length of that ramp.
    sheetCollapsedSV.value = withTiming(state !== 'peek' ? 1 : 0, crumbFade);
  }, []);
  // Bumped to imperatively drop whichever sheet is open down to its "peek" state — driven by
  // handleCameraChanged below, the moment the user starts panning/zooming the map.
  const [peekSheetSignal, setPeekSheetSignal] = useState(0);
  // The country, destination and spot sheets peek on the UI thread from this (see their peekSV): bumping the state above
  // re-rendered the whole map screen first, so the sheet only started moving well after the gesture had.
  const peekSheetSV = useSharedValue(0);
  const wasMapGestureActiveRef = useRef(false);

  // ── Is the map being interacted with? ─────────────────────────────────────────────────────────────────
  // Timer-free and deterministic: true while at least one finger is down AND the map has actually moved since that
  // touch began, or while the map itself reports a gesture (which also covers momentum). The map's own flag alone
  // isn't enough — it flickers false between the steps of a slow pinch, so a selection landing in one of those gaps
  // looked like "no gesture" and pulled the sheet up while the user's fingers were still on the map.
  const fingersDownRef = useRef(0);
  const maxFingersRef = useRef(0);          // most fingers down at once in the current touch sequence
  const mapMovedThisTouchRef = useRef(false);
  const handleRootTouchStart = useCallback((e: { nativeEvent: { touches: unknown[] } }) => {
    const n = e.nativeEvent.touches.length;
    if (n <= 1) { maxFingersRef.current = 1; mapMovedThisTouchRef.current = false; }   // a new touch sequence begins
    else maxFingersRef.current = Math.max(maxFingersRef.current, n);
    fingersDownRef.current = n;
  }, []);
  const handleRootTouchEnd = useCallback((e: { nativeEvent: { touches: unknown[] } }) => {
    fingersDownRef.current = e.nativeEvent.touches.length;
  }, []);
  const isMapInteracting = useCallback(
    () => wasMapGestureActiveRef.current || (fingersDownRef.current > 0 && mapMovedThisTouchRef.current),
    [],
  );
  // Same "is a finger actively dragging the map" question, but WITHOUT isMapInteracting's sticky
  // wasMapGestureActiveRef component — that flag covers momentum, staying true through a fling's
  // whole deceleration glide even after the finger has lifted. A tap that lands on a pin/pill while
  // a previous pan is still coasting is a deliberate selection, not a mid-gesture accident (the tap's
  // own touch sequence resets mapMovedThisTouchRef at touch-start, so this is only ever true if THIS
  // touch itself is what's dragging the map — which a Pressable onPress firing at all rules out).
  // Used at the sheet's peek-vs-collapsed decision on tap so a pin tapped mid-momentum still opens
  // to half-screen instead of getting stuck peeking.
  const isFingerDraggingMap = useCallback(
    () => fingersDownRef.current > 0 && mapMovedThisTouchRef.current,
    [],
  );
  // A press on a pin, pill, spot or the back pill that is really part of a pinch — a finger of the pinch lifting over
  // it, which iOS delivers as a tap — is not a selection. A pinch by definition has a second finger, and a real tap
  // only ever has one, so that is all this checks. It must NOT also look at whether the map is "interacting": the
  // map's gesture flag stays true after the last camera event until the map goes idle, so a genuine tap made right
  // after a zoom was swallowed and the user had to tap twice (seen on device: pressBlocked=true with
  // mapMovedThisTouch=false, isMapInteracting=true, then the second tap 0.7s later went through).
  const pressBlocked = useCallback(() => maxFingersRef.current >= 2, []);
  const showMapMenuRef       = useRef(false);
  // Keep ref in sync so MapView's native onPress/onCameraChanged can read current menu
  // state synchronously without needing it in those callbacks' own dependency arrays.
  showMapMenuRef.current    = showMapMenu;

  // ── Animation refs ────────────────────────────────────────────────────────
  const worldPillAnim    = useRef(new Animated.Value(1)).current;
  const breadcrumbAnim   = useRef(new Animated.Value(0)).current;
  // Reanimated shared values — animate width+opacity on the UI thread so gestures don't block them
  const returnPromptProgress     = useSharedValue(0);
  const destReturnPromptProgress = useSharedValue(0);
  // Track visible state so we don't restart an in-progress animation on every camera frame
  const returnPromptVisibleRef     = useRef(false);
  const destReturnPromptVisibleRef = useRef(false);
  // While the breadcrumb fades out on a selection change (another destination tapped at bottom-screen, or an X close), it
  // keeps exactly what it showed at the tap: its name (frozenCrumb) and its return arrows (no prompt may open or close
  // them meanwhile). Otherwise the camera leaving for the new view opened the arrow, or the new name showed, mid-fade.
  const crumbFrozenRef = useRef(false);
  const frozenCrumbFadeRef = useRef(false);   // a fadeCrumbForNewSelection is running (it unfreezes when done)
  const crumbFadeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [frozenCrumb, setFrozenCrumb] = useState<{ name: string; country: string; countryCode: string; standalone: boolean; countryOnly?: boolean } | null>(null);
  const worldPillScale  = useMemo(() => worldPillAnim.interpolate({ inputRange: [0, 1], outputRange: [0.88, 1] }), []);
  const breadcrumbScale = useMemo(() => breadcrumbAnim.interpolate({ inputRange: [0, 1], outputRange: [0.88, 1] }), []);
  // The breadcrumbs' return arrows. Nothing about them changes the layout: animating the arrow's width (0→20 pt) laid the
  // pill out again every frame, alongside React's own commits, which are heaviest while a big destination's pins re-render
  // during a pan, so it stuttered; a layout transition instead animated some of the nested views and snapped others (the
  // pill jumped to its new width and the arrow landed on the name). So the arrow's slot (CRUMB_ARROW_SLOT) is always in the
  // layout, and while the arrow is hidden transforms close it up: everything left of the slot shifts right by half of it
  // and everything right of it shifts left by half, so the pill reads as that much narrower and still centred. Each pill
  // background is drawn as two overlapping capsules, one riding with each side (two same-height capsules overlapping on
  // one line are exactly one capsule), so the shape stays whole at every step. All of it runs on the UI thread from the
  // prompt's progress value, and the arrow fades with it.
  const countryArrowStyle = useAnimatedStyle(() => ({ opacity: returnPromptProgress.value }));
  const destArrowStyle = useAnimatedStyle(() => ({ opacity: destReturnPromptProgress.value }));
  const countryCrumbLeft = useAnimatedStyle(() => ({ transform: [{ translateX: (CRUMB_ARROW_SLOT / 2) * (1 - returnPromptProgress.value) }] }));
  const countryCrumbRight = useAnimatedStyle(() => ({ transform: [{ translateX: -(CRUMB_ARROW_SLOT / 2) * (1 - returnPromptProgress.value) }] }));
  const destCrumbLeft = useAnimatedStyle(() => ({ transform: [{ translateX: (CRUMB_ARROW_SLOT / 2) * (1 - destReturnPromptProgress.value) }] }));
  const destCrumbRight = useAnimatedStyle(() => ({ transform: [{ translateX: -(CRUMB_ARROW_SLOT / 2) * (1 - destReturnPromptProgress.value) }] }));

  // Gate for the TOP breadcrumb ("Australia | Sydney"): visible only once the user has panned
  // or zoomed away from the selected country/destination, OR the sheet has dropped to its
  // bottom-screen state. Otherwise the sheet's own header already names what's selected, so
  // the breadcrumb is redundant there. Every input is ALREADY an animated 0..1 value — the
  // two return-prompt progress values and the peek value — so taking their max inherits those
  // existing eases and needs no timing of its own. Declared here, below all three, since a
  // worklet capturing a `const` declared further down hits its temporal dead zone.
  // sheetCollapsedSV overrides all of that whenever the open sheet sits at half-screen — the
  // return-prompt/peek inputs above don't know about the sheet's own snap state (they're about
  // panning away from "home"), so on their own a showing return arrow kept the bar up at
  // half-screen, and a stale/transient return-prompt value could show it right as a sheet opens.
  const crumbGateStyle = useAnimatedStyle(() => ({
    opacity: (1 - sheetCollapsedSV.value) * Math.max(
      returnPromptProgress.value,
      destReturnPromptProgress.value,
      crumbPeekSV.value,
    ),
  }));
  // With nothing selected there is no breadcrumb, so it can't push the selector down: forget its last measured width. A
  // close left that width (and a fade input) behind, and the selector stayed pushed down over an empty map.
  // The gate's inputs are reset to "hidden" too. A sheet closed while peeking (the map had been panned) left them at
  // "show", so the next pin tap mounted the breadcrumb visible and it faded out over the new sheet's slide: a flash.
  const hasBreadcrumb = !!(selectedCountry || selectedDest || selectedSpot);
  useLayoutEffect(() => {
    if (hasBreadcrumb) return;
    crumbFrozenRef.current = false;
    setFrozenCrumb(null);
    crumbWidthSV.value = 0;
    crumbPeekSV.value = 0;
    sheetCollapsedSV.value = 1;
    returnPromptProgress.value = 0; returnPromptVisibleRef.current = false;
    destReturnPromptProgress.value = 0; destReturnPromptVisibleRef.current = false;
  }, [hasBreadcrumb]);
  // A breadcrumb wide enough to reach the map-type selector (top-right) pushes the selector down to just below it, in
  // step with the breadcrumb's own fade, and it returns to the corner when the breadcrumb is hidden or narrow again.
  const layersShiftStyle = useAnimatedStyle(() => {
    const gate = (1 - sheetCollapsedSV.value) * Math.max(
      returnPromptProgress.value,
      destReturnPromptProgress.value,
      crumbPeekSV.value,
    );
    const crumbRight = (SCREEN_W_GLOBAL + crumbWidthSV.value) / 2;
    const layersLeft = SCREEN_W_GLOBAL - 12 - MAP_PILL_BTN;
    const overlaps = crumbWidthSV.value > 0 && crumbRight + 8 > layersLeft;
    return { transform: [{ translateY: overlaps ? gate * (CRUMB_PILL_H + 8) : 0 }] };
  });
  // Keeps touch handling in lockstep with that opacity, whichever path drove it — the
  // destination prompt is written from BOTH a memo and handleCameraChanged's raw camera
  // events, so watching the rendered value is the only way to catch every case. Without this
  // an invisible breadcrumb keeps swallowing taps at the top of the map.
  const [crumbInteractive, setCrumbInteractiveNow] = useState(false);
  // Not while a sheet is being dragged or settling (see sheetMotion.ts): the latest value goes in once it has come to rest.
  const crumbInteractiveWantRef = useRef(false);
  const crumbInteractiveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const setCrumbInteractive = useCallback((v: boolean) => {
    crumbInteractiveWantRef.current = v;
    if (crumbInteractiveTimerRef.current) return;
    const apply = () => {
      if (sheetInMotion()) { crumbInteractiveTimerRef.current = setTimeout(apply, 120); return; }
      crumbInteractiveTimerRef.current = null;
      setCrumbInteractiveNow(crumbInteractiveWantRef.current);
    };
    apply();
  }, []);
  useAnimatedReaction(
    () => sheetCollapsedSV.value <= 0.5
      && Math.max(returnPromptProgress.value, destReturnPromptProgress.value, crumbPeekSV.value) > 0.05,
    (visible, prev) => { if (visible !== prev) runOnJS(setCrumbInteractive)(visible); },
  );

  // Show "Return" only after the camera has settled into the country view, and only if the
  // user has since panned or zoomed away from that settled position.
  const showReturnPrompt = useMemo(() => {
    if (!selectedCountry || selectedDest || !countryHomeRegion) return false;
    const zoomedOut = region.latitudeDelta > countryHomeRegion.latitudeDelta * 1.6;
    const pannedAway =
      Math.abs(region.latitude  - countryHomeRegion.latitude)  > countryHomeRegion.latitudeDelta  * 0.45 ||
      Math.abs(region.longitude - countryHomeRegion.longitude) > countryHomeRegion.longitudeDelta * 0.45;
    return zoomedOut || pannedAway;
  }, [selectedCountry, selectedDest, countryHomeRegion, region]);

  const showDestReturnPrompt = useMemo(() => {
    // NOT gated on selectedSpot — a genuine user pan away from the destination while a spot
    // is open should still offer the way back, same as with no spot selected. The carousel-
    // swipe false positive this used to guard against (each swipe reframes the camera tightly
    // on one spot via fitSpotView/handleActiveSpotChange, which is naturally a big pan+zoom
    // away from the destination-wide destHomeRegion even though the user never touched the
    // map) is instead handled at the source: handleActiveSpotChange sets
    // suppressDestReturnPromptRef itself for the duration of its own camera move, the same
    // guard every other programmatic camera move in this file already uses.
    if (!selectedDest || !destHomeRegion || suppressDestReturnPromptRef.current) return false;
    const zoomedOut = camZoom < destHomeZoomRef.current - DEST_ZOOMED_OUT_LEVELS;
    return zoomedOut || destPannedAway(region.latitude, region.longitude, region.latitudeDelta, region.longitudeDelta, destHomeRegion, selectedSpot);
  }, [selectedDest, destHomeRegion, region, camZoom, selectedSpot]);

  // The return arrows open and close only while the map is still: during a pan the region state updates every camera
  // frame, so the whole screen re-renders and the pins remount, and the main thread is too busy for the arrow's
  // animation to run smoothly (it stuttered, worst for a big destination's many pins). A change seen mid-gesture waits
  // for the map idle (mapIdleTick) and then plays. Camera moves the app makes itself are not gestures and apply at once.
  const [mapIdleTick, setMapIdleTick] = useState(0);
  useEffect(() => {
    // Fallback for state-driven transitions (e.g. selectedCountry changes while map is static).
    // The ref guard prevents restarting an animation already triggered by handleCameraChanged.
    if (showReturnPrompt === returnPromptVisibleRef.current) return;
    if (isMapInteracting() || crumbFrozenRef.current) return;
    returnPromptVisibleRef.current = showReturnPrompt;
    returnPromptProgress.value = withTiming(showReturnPrompt ? 1 : 0, showReturnPrompt ? { duration: CRUMB_ARROW_MS, easing: Easing.out(Easing.cubic) } : { duration: 200 });
  }, [showReturnPrompt, returnPromptProgress, mapIdleTick]);

  useEffect(() => {
    if (showDestReturnPrompt === destReturnPromptVisibleRef.current) return;
    if (isMapInteracting() || crumbFrozenRef.current) return;
    destReturnPromptVisibleRef.current = showDestReturnPrompt;
    destReturnPromptProgress.value = withTiming(showDestReturnPrompt ? 1 : 0, showDestReturnPrompt ? { duration: CRUMB_ARROW_MS, easing: Easing.out(Easing.cubic) } : { duration: 200 });
  }, [showDestReturnPrompt, destReturnPromptProgress, mapIdleTick]);

  // Center the world view on the user's longitude at first load (fallback: Europe).
  useEffect(() => {
    (async () => {
      try {
        const { status } = await Location.requestForegroundPermissionsAsync();
        if (status !== 'granted') return;
        const loc = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Balanced });
        // Only center on user's longitude if the user hasn't already navigated somewhere.
        if (selectedCountryRef.current) return;
        const lng = loc.coords.longitude;
        setRegion(prev => ({ ...prev, longitude: lng }));
        setCameraShortest({
          centerCoordinate: [lng, 20],
          zoomLevel: 1,
          animationDuration: 0,
        });
      } catch {}
    })();
  }, []);

  // ── Map data ─────────────────────────────────────────────────────────────
  // The longitude-span actually visible across the screen at its centre — the zoom measure
  // ALL pin planning keys off. Derived from the camera's true zoom (world width = 512·2^z
  // pt, so visible span = W·360/(512·2^z)) rather than the bounds-derived
  // region.longitudeDelta, which the 3D globe inflates to most of the hemisphere at wide
  // zooms (see camZoom's comment). min() keeps the two in agreement at flat/deep zooms
  // (where bounds are accurate) and guards the zoom=0 initial state.
  // LOOK-AHEAD while a close zooms out. Closing a destination/country/spot flies the camera to a known, wider view
  // over ~600ms, but everything planned from `camZoom` only learns about that zoom as the (heavy) per-frame renders
  // catch up — in practice after the animation had finished. So the pins the wider view won't have stayed on screen,
  // piled on top of each other, then faded out once the camera had settled. For the duration of the move, photo-pin /
  // spot / rank planning therefore reads the TARGET zoom (planZoom) instead: the pins that don't belong there start
  // their (native-driven) fade on the very first frame and are mostly gone by the time the map is crowded. Cleared on
  // the first idle, a user gesture, a new selection, or a safety timer — see beginClosePlan / releaseHeldSelection.
  // Country pills deliberately keep the live zoom: they belong to the wider view and would otherwise pop in over a
  // still zoomed-in map.
  const planZoomTargetRef = useRef<number | null>(null);
  // A destination tap flying in to its default view (see destTapHandoff): set at the tap, ended at the map idle once the
  // camera is there, by a gesture, or by its safety timer; another selection stops it applying.
  // `from`: the selection before the tap, which the destination photo pins keep planning for until the handoff (see
  // destPhotoPlan).
  // `spots`: what the landing view will show (spotsInTapView).
  // `fromDot`: it was showing as a dot at the tap, not a photo pin (destPhotoShownRef). It then stays a dot until its spot
  // pins take over: its photo pin used to appear as the zoom-in passed its tier and fade straight out again.
  type DestTapPlan = { destId: string; target: number; from: { country: CountryCluster | null; dest: Destination | null }; spots: Spot[]; fromDot: boolean };
  // Whether a destination's photo pin is on screen this render (promoted, and its tier on at the live zoom).
  const destPhotoShownRef = useRef<(id: string) => boolean>(() => false);
  const [destTapPlan, setDestTapPlan] = useState<DestTapPlan | null>(null);
  // A spot selected from further out than its destination's default view (from search, say): its destination's pin and dot
  // stay off the map while the camera flies in. Selected, the destination's pin is drawn at every zoom, so it came up at the
  // start of the flight and went again once the camera passed the destination's default view, where its spots take over.
  // Ends once the camera is past that view (the map idle), at the user's own gesture, or after SPOT_FLIGHT_MAX_MS.
  const [spotFlightDestId, setSpotFlightDestId] = useState<string | null>(null);
  const spotFlightDestIdRef = useRef<string | null>(null);
  const spotFlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const endSpotFlight = useCallback(() => {
    if (spotFlightTimerRef.current) { clearTimeout(spotFlightTimerRef.current); spotFlightTimerRef.current = null; }
    if (!spotFlightDestIdRef.current) return;
    spotFlightDestIdRef.current = null;
    setSpotFlightDestId(null);
  }, []);
  const beginSpotFlight = useCallback((destId: string) => {
    spotFlightDestIdRef.current = destId;
    setSpotFlightDestId(destId);
    if (spotFlightTimerRef.current) clearTimeout(spotFlightTimerRef.current);
    spotFlightTimerRef.current = setTimeout(endSpotFlight, SPOT_FLIGHT_MAX_MS);
  }, [endSpotFlight]);
  const destTapPlanRef = useRef<DestTapPlan | null>(null);
  const destTapPlanTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const endDestTapPlan = useCallback(() => {
    if (destTapPlanTimerRef.current) { clearTimeout(destTapPlanTimerRef.current); destTapPlanTimerRef.current = null; }
    if (!destTapPlanRef.current) return;
    destTapPlanRef.current = null;
    setDestTapPlan(null);
  }, []);
  const beginDestTapPlan = useCallback((destId: string, target: number, from: DestTapPlan['from'], spots: Spot[], fromDot: boolean) => {
    if (target <= camZoomRef.current + ZOOM_EPSILON) { endDestTapPlan(); return; }   // not a flight in
    destTapPlanRef.current = { destId, target, from, spots, fromDot };
    setDestTapPlan(destTapPlanRef.current);
    if (destTapPlanTimerRef.current) clearTimeout(destTapPlanTimerRef.current);
    // The safety net ends the plan only if the flight never got near its target. A flight that has landed waits for the
    // map idle to end it (handleMapIdle, with the exact resting zoom): the last camera event of a flight can report a zoom
    // a hair under the target, and ending the plan on that (the idle came later than this timer, the map still loading
    // the landing view's tiles and photos) showed the destination's pin again over its spots until the idle put it right.
    const startedAt = Date.now();
    const check = () => {
      destTapPlanTimerRef.current = null;
      const plan = destTapPlanRef.current;
      if (!plan) return;
      const landed = camZoomRef.current >= plan.target - DEST_TAP_HANDOFF_LEAD;
      if (landed && Date.now() - startedAt < DEST_TAP_PLAN_IDLE_MAX_MS) { destTapPlanTimerRef.current = setTimeout(check, 500); return; }
      endDestTapPlan();
    };
    destTapPlanTimerRef.current = setTimeout(check, DEST_TAP_PLAN_MAX_MS);
  }, [endDestTapPlan]);
  // Set by a back tap ("← Destination", "← Country"; see beginBackPlan): its target is kept although the parent is
  // selected, so the pins plan at the parent's view from the tap exactly as for an X close.
  const planWithSelRef = useRef(false);
  // Set by every close plan, an X close (beginClosePlan) as much as a back tap (beginBackPlan): the pins plan at the
  // target from the first frame to the map idle, whatever the camera does on the way. An X close used to follow the live
  // zoom for its destination photo tiers and to drop its plan once the camera started climbing back in, which its fly-to
  // does after arcing out past the target: the pins switched tier by tier and the spot pins clumped all the way out,
  // where the back tap's held plan switched once and stayed put.
  const planHoldRef = useRef(false);
  // From an X tap until its close runs (see handleCloseToMap): the map comes to rest once the pins have faded, and that
  // idle must not end the plan the close is about to take over (Auckland's spot pins came back, bunched, for the first
  // frames of the zoom-out).
  const xClosePendingRef = useRef(false);
  // See releaseHeldSelection.
  const planLandedRef = useRef<NavSel | null>(null);
  // A landed plan (planLandedRef) ends with the next selection change.
  if (planLandedRef.current && !sameNavSel(planLandedRef.current, { country: selectedCountry?.countryCode ?? null, dest: selectedDest?.id ?? null, spot: selectedSpot?.id ?? null })) {
    planLandedRef.current = null;
    planWithSelRef.current = false;
    planHoldRef.current = false;
    planZoomTargetRef.current = null;
  }
  if ((selectedCountry || selectedDest) && !planWithSelRef.current) { planZoomTargetRef.current = null; planHoldRef.current = false; }
  let planZoomTarget = planZoomTargetRef.current;
  // The same look-ahead for closing a spot back INTO its destination (the "‹ Destination" back), which keeps the
  // destination selected and so can't use planZoomTarget (cleared above while one is selected). Spot pins, dots and names
  // plan at the destination's default view from the first frame of the zoom-out instead of bunching up at the old zoom.
  // Cleared on the first idle, a user gesture or a safety timer, like planZoomTarget.
  const spotCloseTargetRef = useRef<number | null>(null);
  const spotCloseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A close only ever zooms OUT to its target, so once the camera has reached it, or is zooming in, the close is over:
  // drop the target here rather than trusting the idle event, gesture or timer to clear it. A target left behind froze
  // the spot pin plan at the destination's default view (handoffZoom pinned to it, closeViewScale cancelling the live
  // zoom), so zooming in on a selected destination never gave its collapsed spot pins their photos.
  const lastCamZoomRef = useRef(camZoom);
  {
    const zoomingIn = camZoom > lastCamZoomRef.current + 0.01;
    lastCamZoomRef.current = camZoom;
    const arrived = (t: number | null) => t !== null && (camZoom <= t + 0.05 || zoomingIn);
    if (arrived(spotCloseTargetRef.current)) {
      spotCloseTargetRef.current = null;
      if (spotCloseTimerRef.current) { clearTimeout(spotCloseTimerRef.current); spotCloseTimerRef.current = null; }
    }
    // A back tap's plan (planWithSelRef) is not ended here: its fly-to can pass the target and come back in, and the
    // country target is an estimate the camera may not reach exactly, either of which ended it mid-flight and let the
    // destination photo pins bunch up on the way out. It ends at the map idle instead (see releaseSpotCloseTarget).
    if (!planHoldRef.current && arrived(planZoomTargetRef.current)) { planZoomTargetRef.current = null; planZoomTarget = null; }
  }
  const closeTarget = planZoomTargetRef.current ?? spotCloseTargetRef.current;
  // Pin planning runs ahead of the (heavy, laggy) per-frame renders.
  // - A close that flies to a known wider view plans AT that view from its first frame (planZoomTarget): the spot pins
  //   and photo pins the wider view doesn't have start leaving at once, and no intermediate zoom's pin set (many photo
  //   pins, bunched) ever appears on the way. Reading the live zoom there flashed exactly that set.
  // - Any other zoom-out (a pinch) reads the zoom the camera is PREDICTED to reach by the time the render lands: live
  //   zoom minus the measured outward velocity x the render lag, so pins demote one at a time as each crosses its own
  //   threshold rather than piling up first.
  const planZoom = planZoomTarget !== null
    ? Math.min(camZoom, planZoomTarget)
    : Math.min(camZoom, camZoom - zoomOutLead);
  // The destination <-> spot handoff (which pin shows, and from what zoom) must follow the zoom the camera is really at —
  // or, for a close, the known target — never the velocity prediction above: a pinch that merely starts to zoom out would
  // otherwise read as already past the destination's default zoom, flash its pin in and its spot pins out, then undo it
  // when the gesture settled.
  // A back tap's plan (planWithSelRef) holds the target outright, even where its fly-to arcs out past the target and back
  // in (Wellington → New Zealand dips to zoom 2 before landing at 3.9): following the live zoom there switched every photo
  // pin off for the dip and back on as the camera climbed in, a burst of pins on landing.
  const backPlan = planHoldRef.current && planZoomTargetRef.current !== null;
  // A destination tap's flight in (destTapPlan): its pin and its spot pins switch over in one step a little before the
  // camera lands (DEST_TAP_HANDOFF_LEAD), the spot pins already holding their photos, rather than the pin waiting for the
  // camera to settle, then the small spot pins appearing, then their photos fading in one by one.
  const destTapHandoff = destTapPlan && selectedDest?.id === destTapPlan.destId && camZoom >= destTapPlan.target - DEST_TAP_HANDOFF_LEAD
    ? Math.max(camZoom, destTapPlan.target) : null;
  const handoffZoom = backPlan ? closeTarget! : closeTarget !== null ? Math.min(camZoom, closeTarget) : destTapHandoff ?? camZoom;
  // Each photo tier's on/off: on at and past its gate. Zooming out, Mapbox hides a tier itself the frame the camera passes
  // its gate (the layer's minZoomLevel), so this needs no look-ahead: it used to switch tiers off ahead of the camera to
  // make up for the render lag, which on a fast pinch blanked pins that were still above their gates for a frame or two.
  // What this decides is the fade back in, zooming in. A close or back tap (backPlan) switches the tiers at its target at
  // once, whatever its fly-to does on the way: its zoom-out passes many tiers' gates, and each tier's pins lingered until
  // the camera reached its gate, clumping on the way out.
  const destTierOnRef = useRef<Map<string, boolean>>(new Map());
  // A country's zoom-in (handleCountryPress): its tiers switch on at the zoom the camera is flying to, from the tap. The
  // live zoom reaches React late in a zoom-in (camera updates are held while the sheet slides up, and lag the camera
  // otherwise), so the tiers it passed near the end only came on once the camera had landed, a second batch of photo
  // pins half a second after the first. Each pin still shows only as the camera itself passes its gate (destTierStyle's
  // native ramp). Ends at the map idle after the flight, a gesture, the next selection or its safety timer.
  const zoomInTierRef = useRef<{ target: number; since: number; cc: string } | null>(null);
  const zoomInTierTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The tier layers' own on/off always follows the live zoom, also during a back or close plan: that plan routes its pins
  // through the data instead (planTier in nativeDestPins), so the layers' styles change a few at a time as the camera
  // passes their gates rather than ~30 at once at the tap, each a main-thread Mapbox updateLayer (a profiled ~60 ms of
  // the back tap's commit).
  if (zoomInTierRef.current && selectedCountry?.countryCode !== zoomInTierRef.current.cc) zoomInTierRef.current = null;
  const zoomInTier = zoomInTierRef.current;
  const tierZoom = zoomInTier ? Math.max(camZoom, zoomInTier.target) : camZoom;
  const destTierOn = (tier: string): boolean => {
    const on = destGateOn(tier, tierZoom);
    destTierOnRef.current.set(tier, on);
    return on;
  };
  // How much wider the view a close is flying to is than the one the camera reports right now (1 when no close is under
  // way). The viewport spot query and the spot pin plan scale the live bounds by it, so they work in the target view from
  // the first frame: the bounds lag the camera, and a close used to show only the few spots inside the old zoomed-in view
  // as dots at first, the rest arriving as the bounds caught up.
  const closeViewScale = closeTarget !== null ? Math.pow(2, Math.max(0, camZoom - handoffZoom)) : 1;
  // While such a close is under way, pins that leave fade out quickly (see FadePin) instead of lingering.
  closeFade.fast = closeTarget !== null;
  // The bounds-derived span lags the same way, so it's ignored while looking ahead.
  const planRegionLng = planZoomTarget !== null ? Infinity : region.longitudeDelta;
  const planLngDelta = useMemo(() => Math.min(
    planRegionLng,
    SCREEN_W_GLOBAL * 360 / (512 * Math.pow(2, planZoom)),
  ), [planRegionLng, planZoom]);
  // pillVisibleLngDelta (below), looking ahead — for the photo-pin plan only.
  const pillPlanLngDelta = useMemo(() => Math.min(
    planRegionLng,
    SCREEN_W_GLOBAL * 360 / (256 * Math.pow(2, planZoom)),
  ), [planRegionLng, planZoom]);

  // The TRUE visible span (256-convention zoom mapping, which matches what's actually on
  // screen) — used ONLY for the country-pill default-view cutoff, where "has the user
  // zoomed in past this country's default view?" must be answered against reality. The
  // destination dot/photo logic deliberately stays on planLngDelta's scale: its thresholds
  // were tuned against that scale and read well in practice (recalibrating them made dots
  // appear far too late — e.g. none at France's default view).
  const pillVisibleLngDelta = useMemo(() => Math.min(
    region.longitudeDelta,
    SCREEN_W_GLOBAL * 360 / (256 * Math.pow(2, camZoom)),
  ), [region.longitudeDelta, camZoom]);

  // Pan-invariant: derived from longitudeDelta (see panInvariantLatDelta) so panning north/
  // south never flips the rank tier — which would otherwise reshuffle eligibleDests and the
  // photo-promotion plan mid-pan and glitch the pins.
  const visibleRank = useMemo(() => getVisibleRank(panInvariantLatDelta(planLngDelta)), [planLngDelta]);

  // ── Planning set (pan-invariant) ────────────────────────────────────────────
  // Every destination ELIGIBLE to be shown at the current zoom — rank tier + selection
  // rules — but WITHOUT any viewport-bounds culling. This deliberately does not depend on
  // the camera centre, only on `visibleRank` (a zoom step-function), so it stays a stable
  // reference while panning. The photo-promotion plan is computed over THIS set, so the
  // greedy collision resolution sees the same destinations every frame during a pan and can
  // never flip a visible pin's state just because an off-screen neighbour scrolled in or out
  // of a viewport-culled candidate list (the root cause of the pan glitching).
  // Countries whose own default view the camera is inside (the same pill cutoff destPinPlan's in-country bypass uses).
  // Keyed by a string so it only changes when a country crosses its cutoff, not on every camera frame.
  const insideCountriesKey = useMemo(
    () => DEST_COUNTRY_CODES.filter(c => pillPlanLngDelta < getCountryPillCutoffLngDelta(c) * Math.pow(2, DEST_GATE_LEAD)).join(','),
    [pillPlanLngDelta]);
  const insideCountries = useMemo(() => new Set(insideCountriesKey ? insideCountriesKey.split(',') : []), [insideCountriesKey]);
  // The deepest rank whose photo pins have joined the layer at this zoom (DEST_GATE_LEAD ahead of its gate).
  const gateRank = useMemo(() => {
    const lat = panInvariantLatDelta(planLngDelta) / Math.pow(2, DEST_GATE_LEAD);
    let r = 0;
    for (const [k, l] of Object.entries(PROMOTE_LATDELTA_BY_RANK)) if (lat <= l) r = Math.max(r, Number(k));
    return r;
  }, [planLngDelta]);
  const eligibleDests = useMemo(() => {
    const results: Destination[] = [];
    const added = new Set<string>();
    for (const d of DESTINATIONS) {
      const saved = visitIndex.isDestVisited(d.id);
      // Bypass for a destination's siblings applies whether the country got selected
      // explicitly (selectedCountry) OR only implicitly via a directly-selected destination
      // (e.g. reached through search with no country context) — either way, its country
      // shouldn't blink out other destinations there.
      // With a spot selected, none of this applies: the destinations follow the zoom rules like any others, so zooming out
      // from a spot thins its country's dots as usual (see stampGeoJSON).
      const inSelectedCountry = !selectedSpot
        && (selectedCountry?.country === d.country || selectedDest?.country === d.country);
      const isSelected = !selectedSpot && selectedDest?.id === d.id;
      // Eligible if: it's the selected destination; or in the selected country (always shown);
      // or within the current rank tier (or saved, which is always shown); or a rank-1 anchor
      // worldwide while drilled into a country/destination (so every country pill can form).
      // gateRank: also eligible from the moment its photo pin joins the layer, transparent, ahead of its gate.
      const rankOk = d.rank <= visibleRank || Math.max(1, d.rank - (saved ? 1 : 0)) <= gateRank || saved;
      const anchorRank1 = !selectedSpot && (selectedCountry || selectedDest) && d.rank === 1;
      // Inside a country's own view (its pill has gone) every one of its destinations is a candidate at once, whatever
      // its rank: the native pin layer then reveals each one by collision as room opens up, which Mapbox fades in.
      // A pin added to the layer's data instead appears instantly (Mapbox skips the fade for symbols in freshly
      // reloaded data), which is how rank-4 pins (Whanganui, Kāpiti Coast, Wairarapa) used to pop in mid-zoom.
      const insideCountry = insideCountries.has(d.countryCode);
      if (!(isSelected || inSelectedCountry || rankOk || anchorRank1 || insideCountry)) continue;
      results.push(d);
      added.add(d.id);
    }
    return results;
  }, [visibleRank, gateRank, visitIndex, selectedCountry, selectedDest, insideCountries, selectedSpot]);

  // NOTE: there is deliberately NO viewport-bounds culling of the render set. There are only
  // ~45 destinations total, so rendering every eligible one (Mapbox natively clips whatever
  // falls off-screen) costs nothing — and, crucially, it means the rendered pin/stamp set is
  // a *pan-invariant* function of zoom + selection. A viewport cull, by contrast, depends on
  // the camera centre and so produced a brand-new render array on every throttled pan frame
  // (even when its contents were identical), which re-fed the stamp ShapeSource and re-mounted
  // every MarkerView each frame — the churn that made closely-spaced pins flicker/fight while
  // panning. Driving the render straight off the pan-invariant eligible set removes it.

  // Country pills: a priority + collision-aware selection over the full, static
  // COUNTRY_GROUPS list (not the viewport-filtered visible set), so an unselected country's
  // pin persists at every zoom level and never blinks out in the band where its destination
  // pins begin to appear.
  //
  // Four rules govern which pins actually get shown:
  //  1. The selected country's (or selected destination's country's) own pin never shows —
  //     the breadcrumb pill at the top of the screen already names it.
  //  2. A country's pin only shows while zoomed OUT wider than that country's own default
  //     view (getCountryPillCutoffLngDelta) — zoomed in past it, the user is "inside" the
  //     country and its destination pins are the relevant context instead.
  //  3. Remaining countries are prioritized by real-world tourism prominence
  //     (getCountryPopularity) — more famous countries keep their pin over less famous ones.
  //  4. As many pins as possible are shown at once: a greedy placement (same pan-invariant
  //     mercatorPx projection destPinPlan uses, so this is stable while panning) walks the
  //     priority order and only rejects a candidate if it would genuinely overlap an
  //     already-placed, higher-priority pin (rectangular pill-footprint test).
  // ── Selection as seen by the pin / pill / stamp PLANNING ────────────────────────────────────────────────────────
  // Which destinations are eligible, which get photo pins, which pills show and which stamp tier is on all depend on the
  // selection. Closing a destination clears it at once, but the camera takes ~600ms to zoom out, so all of that used to
  // re-plan against a still-zoomed-in camera: pins and pills the selection had been propping up faded out, then faded
  // back in as the camera caught up — a flash. Here the planning keeps seeing the last selection through a close, and
  // lets go on the first map idle (the zoom-out has settled) or the first map gesture, so it re-plans once at the
  // settled zoom. Any new selection applies immediately.
  // A close that zooms OUT doesn't wait: beginClosePlan plans for the wider view from the first frame and drops the
  // selection at once (see planZoomTarget), so the pins that don't belong there fade during the zoom. The hold above
  // remains for a close that stays put or zooms in.
  const heldSelRef = useRef<{ country: CountryCluster | null; dest: Destination | null }>({ country: null, dest: null });
  const [, setHeldSelTick] = useState(0);
  if (selectedCountry || selectedDest) heldSelRef.current = { country: selectedCountry, dest: selectedDest };
  // The selection an X close is heading to, from the tap (setNavTarget in handleCloseToMap). The X keeps the old
  // selection while its sheet slides off, so planning against the selection re-planned every pin a second time when the
  // close landed; planning against the target makes the pins reach their final state during the transition. It ends
  // the moment the selection lands on the target or changes to anything else (navTargetStatus), so it can never outlive
  // its close or restore an old selection.
  // The selected country whose X close was tapped: its border highlight fades out from the tap. Tied to that selection
  // object, so selecting a country again (a new cluster) shows its highlight normally; no reset needed.
  const [highlightClosingFor, setHighlightClosingFor] = useState<CountryCluster | null>(null);
  // "← Country": the country sheet the back tap shows at once, in a light render of its own, before the selection change
  // (a heavy render: every selection-dependent plan, pill and layer) lands a moment later with the same country. While set,
  // the sheets read it in place of the selection (effCountry and friends below); cleared in the same render the selection
  // lands in, which then reads the same, so the sheet is neither remounted nor moved.
  const [sheetOverride, setSheetOverride] = useState<{ cluster: CountryCluster } | null>(null);
  // The selection as the SHEETS see it: the back tap's country sheet (sheetOverride) until its selection change lands.
  const effCountry = sheetOverride ? sheetOverride.cluster : selectedCountry;
  const effDest = sheetOverride ? null : selectedDest;
  const effSpot = sheetOverride ? null : selectedSpot;
  // The country border highlight: shown for the country the sheets show (effCountry, so a back tap's country highlights
  // with its sheet, at the tap) while no destination is, and faded out from a country X's tap (highlightClosingFor). Its
  // source and layers stay mounted once used: showing, hiding or switching country only changes their filter and opacity
  // (faded natively), instead of adding a vector source and five layers to the map mid-flight, as the back tap's selection
  // change used to do while the camera zoomed out. Hidden, it keeps the last country's outline so its fade can finish.
  const hlTarget = effCountry && !effDest ? effCountry : null;
  const hlLastRef = useRef<CountryCluster | null>(null);
  if (hlTarget) hlLastRef.current = hlTarget;
  const hlCountry = hlLastRef.current;
  const hlShown = !!hlTarget && highlightClosingFor !== hlTarget;
  const navTargetRef = useRef<{ from: NavSel; to: NavSel; country: CountryCluster | null; dest: Destination | null } | null>(null);
  if (navTargetRef.current) {
    const now: NavSel = { country: selectedCountry?.countryCode ?? null, dest: selectedDest?.id ?? null, spot: selectedSpot?.id ?? null };
    if (navTargetStatus(navTargetRef.current.from, navTargetRef.current.to, now) !== 'pending') navTargetRef.current = null;
  }
  const navTarget = navTargetRef.current;
  const planCountry = navTarget ? navTarget.country : selectedCountry ?? heldSelRef.current.country;
  const planDest = navTarget ? navTarget.dest : selectedDest ?? heldSelRef.current.dest;
  const planZoomTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A planned back or X zoom-out that has landed (its camera stopped): its pin plan is KEPT as it stands, so the pins'
  // state at landing is their final state. It ends at the user's next map gesture (handleCameraChanged), the next
  // selection change (checked below, in render) or the next navigation's plan; not at the map idle, the plan's safety
  // timer or the camera settling. Re-planning there (the first back to a country lands off its estimated zoom: no camera
  // cached for it yet) switched some destination pins between photo and small pins after the zoom had ended.
  const releaseHeldSelection = useCallback(() => {
    planLandedRef.current = null;
    const hadTarget = planZoomTargetRef.current !== null;
    if (!heldSelRef.current.country && !heldSelRef.current.dest && !hadTarget) return;
    if (selectedCountryRef.current || selectedDestRef.current) return;
    planZoomTargetRef.current = null;
    planHoldRef.current = false;
    if (planZoomTimerRef.current) { clearTimeout(planZoomTimerRef.current); planZoomTimerRef.current = null; }
    heldSelRef.current = { country: null, dest: null };
    setHeldSelTick(t => t + 1);
  }, []);
  const releaseSpotCloseTarget = useCallback(() => {
    if (xClosePendingRef.current) return;
    planLandedRef.current = null;
    if (spotCloseTimerRef.current) { clearTimeout(spotCloseTimerRef.current); spotCloseTimerRef.current = null; }
    if (planWithSelRef.current) {   // a back tap's plan (see beginBackPlan) ends with the move too
      planWithSelRef.current = false;
      planHoldRef.current = false;
      planZoomTargetRef.current = null;
      if (planZoomTimerRef.current) { clearTimeout(planZoomTimerRef.current); planZoomTimerRef.current = null; }
      setHeldSelTick(t => t + 1);
    }
    if (spotCloseTargetRef.current === null) return;
    spotCloseTargetRef.current = null;
    setHeldSelTick(t => t + 1);
  }, []);
  // A close that zooms OUT to `targetZoom` over `durationMs`: plan for the wider view from the first frame (see
  // planZoomTarget) and let go of the closed selection at once — planning at the final zoom needs no hold to avoid the
  // flash the hold exists for, since the plan no longer changes as the camera catches up. A close that doesn't zoom out
  // keeps the old behaviour (hold, then release at idle).
  const beginClosePlan = useCallback((targetZoom: number, durationMs: number) => {
    if (targetZoom >= camZoomRef.current - ZOOM_EPSILON) return;
    planZoomTargetRef.current = targetZoom;
    planHoldRef.current = true;
    planWithSelRef.current = false;   // the selection is cleared now (an X close planned with it kept: see handleCloseToMap)
    heldSelRef.current = { country: null, dest: null };
    if (planZoomTimerRef.current) clearTimeout(planZoomTimerRef.current);
    // Safety net if no idle ever arrives (the move was cancelled or replaced).
    planZoomTimerRef.current = setTimeout(() => {
      planZoomTimerRef.current = null;
      if (planZoomTargetRef.current === null) return;
      planZoomTargetRef.current = null;
      planHoldRef.current = false;
      setHeldSelTick(t => t + 1);
    }, durationMs + 800);
    setHeldSelTick(t => t + 1);
  }, []);
  // The same plan for a back tap ("← Destination", "← Country"), which selects the parent instead of clearing the selection:
  // the pins plan at the parent's view (targetZoom) from the tap, as for an X close, while the camera waits for the sheet
  // swap and then flies there. Ends when the camera arrives, at the map idle, on a gesture or after the safety timer.
  // `render: false` sets the plan without re-rendering for it now: "← Country" starts it at the tap but renders it once the
  // destination sheet has slid off (see flushCountryBackPlan).
  const beginBackPlan = useCallback((targetZoom: number, durationMs: number, render = true) => {
    if (targetZoom >= camZoomRef.current - ZOOM_EPSILON) return;
    planZoomTargetRef.current = targetZoom;
    planWithSelRef.current = true;
    planHoldRef.current = true;
    if (planZoomTimerRef.current) clearTimeout(planZoomTimerRef.current);
    planZoomTimerRef.current = setTimeout(() => {
      planZoomTimerRef.current = null;
      if (!planWithSelRef.current) return;
      planWithSelRef.current = false;
      planHoldRef.current = false;
      planZoomTargetRef.current = null;
      setHeldSelTick(t => t + 1);
    }, durationMs + 2500);   // generous: the swap's render can hold the camera's start back by a second or more
    if (render) setHeldSelTick(t => t + 1);
  }, []);

  // See zoomInTierRef.
  const endZoomInTier = useCallback(() => {
    if (zoomInTierTimerRef.current) { clearTimeout(zoomInTierTimerRef.current); zoomInTierTimerRef.current = null; }
    if (!zoomInTierRef.current) return;
    zoomInTierRef.current = null;
    setHeldSelTick(t => t + 1);
  }, []);
  const beginZoomInTier = useCallback((cc: string, target: number) => {
    if (target <= camZoomRef.current + ZOOM_EPSILON) { endZoomInTier(); return; }   // not a zoom-in
    zoomInTierRef.current = { target, since: Date.now(), cc };
    if (zoomInTierTimerRef.current) clearTimeout(zoomInTierTimerRef.current);
    zoomInTierTimerRef.current = setTimeout(endZoomInTier, ZOOM_IN_TIER_MAX_MS);
  }, [endZoomInTier]);

  const lastPillsRef = useRef<{ sig: string; value: CountryCluster[] } | null>(null);
  // The span the country pills plan at: the live one, except during a back or close plan (backPlan), where it is the
  // target view's, as for the destination and spot pins. The pills then come into view as the camera pulls back to the
  // country (they are anchored to the map, and the ones the target view adds lie off-screen at the start) instead of
  // appearing a beat after the camera lands, once the throttled zoom updates, the arrival and their fade-in had run.
  const pillTargetLngDelta = backPlan ? SCREEN_W_GLOBAL * 360 / (256 * Math.pow(2, closeTarget!)) : pillVisibleLngDelta;
  const countryPills = useMemo(() => {
    // "visitedCount" is the country's visited destinations (see visitIndex) — the number on its
    // pill's badge.
    const toCluster = (g: (typeof COUNTRY_GROUPS)[number]): CountryCluster => {
      let visitedCount = 0;
      for (const id of g.destIds) {
        if (visitIndex.isDestVisited(id)) visitedCount += 1;
      }
      return {
        country: g.country, countryCode: g.countryCode,
        latitude: g.latitude, longitude: g.longitude,
        count: g.count, minRank: g.minRank, visitedCount,
      };
    };

    // Rule 1: the selected country's pill persists while zoomed OUT (it doesn't need the
    // breadcrumb's duplicate role there: the pill is what marks where the country is), takes
    // precedence over every other pill (see Rule 2/3), and is hidden at or past the country's
    // own default view (its cutoff below, with a margin so the default view itself counts) —
    // there the sheet/breadcrumb already say it, and the pill would just sit over the country.
    // A selected destination's country that ISN'T itself selected (a lateral entry) keeps the
    // old behaviour of showing no pill.
    const candidates: CountryCluster[] = [];
    for (const g of COUNTRY_GROUPS) {
      const isSelectedCountry = planCountry?.countryCode === g.countryCode;
      if (!isSelectedCountry && planDest?.countryCode === g.countryCode) continue;
      // Zoomed in past this country's own default view → its pill never shows (see
      // getCountryPillCutoffLngDelta). Smaller neighbouring countries keep their pills a
      // while longer (their own default views sit deeper), which preserves useful edge
      // context when zoomed into a larger neighbour. Compared against the calibrated
      // pillTargetLngDelta (true on-screen span), not planLngDelta — the planning scale
      // runs ~2× deep, which hid pills long before their default view was reached.
      const cutoff = getCountryPillCutoffLngDelta(g.countryCode);
      if (pillTargetLngDelta < (isSelectedCountry ? cutoff * 1.1 : cutoff)) continue;
      candidates.push(toCluster(g));
    }

    // Rule 2: priority order — real-world fame, then a fixed tiebreak for determinism.
    const byPriority = (a: CountryCluster, b: CountryCluster) => {
      // The selected country always sorts first, so it wins every collision below.
      const aSel = a.countryCode === planCountry?.countryCode;
      const bSel = b.countryCode === planCountry?.countryCode;
      if (aSel !== bSel) return aSel ? -1 : 1;
      const pop = getCountryPopularity(a.countryCode) - getCountryPopularity(b.countryCode);
      if (pop !== 0) return pop;
      return a.countryCode < b.countryCode ? -1 : 1;
    };
    const ordered = [...candidates].sort(byPriority);

    // Rule 3: greedy collision resolution using the same pan-invariant Mercator projection
    // destPinPlan uses (scaled off the true visible span only), so results don't shift
    // while panning.
    // True on-screen scale (see destPinPlan): pills the plan lets through here must not overlap in reality, or Mapbox
    // hides one natively, instantly, instead of it fading out.
    const pxPerDegLng = Dimensions.get('window').width / pillTargetLngDelta;
    // A pill is a WIDE, SHORT shape (flag circle + name card, ~110×26pt), so collision is a
    // rectangle test on the center deltas, not a circular radius. The old 70px circular
    // radius treated two pills stacked ~60px apart VERTICALLY as colliding even though they
    // don't overlap at all (the pill is only ~26pt tall) — which is why dense regions like
    // Europe lost almost every pill at continent zoom, leaving just the top-priority one.
    const PILL_MIN_DX = 100; // ~average pill width: closer than this AND vertically close = overlap
    const PILL_MIN_DY = 30;  // pill height + breathing room

    const placed: { x: number; y: number }[] = [];
    const pills: CountryCluster[] = [];
    // The selected spot's pin always wins space: a pill that would sit on it is dropped.
    const spotPx = selectedSpot
      ? mercatorPx(selectedSpot.coordinates.longitude, selectedSpot.coordinates.latitude, pxPerDegLng)
      : null;
    // Likewise the selected destination's own pin (it persists at any zoom out to its default view).
    const destPx = planDest
      ? mercatorPx(planDest.coordinates.longitude, planDest.coordinates.latitude, pxPerDegLng)
      : null;
    for (const c of ordered) {
      const p = mercatorPx(c.longitude, c.latitude, pxPerDegLng);
      if (spotPx && Math.abs(p.x - spotPx.x) < 85 && Math.abs(p.y - spotPx.y) < 45) continue;
      if (destPx && Math.abs(p.x - destPx.x) < 85 && Math.abs(p.y - destPx.y) < 50) continue;
      let collides = false;
      for (const o of placed) {
        if (Math.abs(p.x - o.x) < PILL_MIN_DX && Math.abs(p.y - o.y) < PILL_MIN_DY) { collides = true; break; }
      }
      if (collides) continue;
      placed.push(p);
      pills.push(c);
    }

    // The same array unless a pill or its badge changed (it is recomputed on every camera frame).
    const sig = pills.map(c => `${c.countryCode}|${c.visitedCount}`).join(',');
    if (lastPillsRef.current && lastPillsRef.current.sig === sig) return lastPillsRef.current.value;
    lastPillsRef.current = { sig, value: pills };
    return pills;
    // Depends on planLngDelta/pillTargetLngDelta only (pan-invariant zoom) — NOT
    // latitudeDelta, which drifts on pan and would otherwise recompute this and re-resolve
    // pill collisions mid-pan.
  }, [savedDestinations, visitIndex, planCountry, planDest, selectedSpot, planLngDelta, pillTargetLngDelta]);

  // Render set = the pan-invariant eligible set (see note above; ~45 pins max, Mapbox clips
  // off-screen). Stable while panning, so the pin/stamp lists never churn on pan.
const destItems = useMemo((): DestItem[] =>
    eligibleDests.map(dest => ({ type: 'pin', dest })),
  [eligibleDests]);

  // Destination photo-promotion: a greedy, priority-ordered, collision-aware placement —
  // never a hard zoom cutoff. Every visible destination always renders as at least a stamp
  // (see stampGeoJSON below); this only decides which subset additionally gets the larger
  // "photo" treatment.
  //
  // STABILITY IS THE PRIORITY: the plan is a *pure function of zoom* (plus the destination
  // set + selection) and is completely independent of the camera centre. Because pairwise
  // on-screen distances between two fixed destinations depend only on the zoom deltas — not
  // on where the map is panned — panning at a fixed zoom produces an identical plan, so pins
  // never glitch stamp↔photo while panning. Zooming changes it monotonically and
  // deterministically, so there's no frame-to-frame flicker either (no dependence on prior
  // frames' decisions).
  const { width: SCREEN_W } = Dimensions.get('window');
  // STAMP_PX must exceed the photo pin diameter (37pt) so two photo pins never overlap —
  // also reused as the minimum spacing between any two promoted photo markers below.
  const STAMP_PX = 44;  // 20% smaller than the original 55, kept proportional to PIN_SIZE

  // Rects of the visible destination name labels, read by the map's onPress (written by destPinPlan below).
  const destLabelHitRef = useRef<{ pxPerDegLng: number; rects: { id: string; rect: { l: number; r: number; t: number; b: number } }[] }>({ pxPerDegLng: 1, rects: [] });
  // ── Destination photo pins: one zoom-only plan ─────────────────────────────────────────────────────────────────────
  // Each destination gets a PHOTO ZOOM: the zoom from which it shows as a photo pin with its name. The plan walks the
  // zoom ladder (DEST_LADDER) from wide to close over EVERY destination in the world (never just what is on screen) and,
  // at each step, keeps every pin it has already placed and then adds the newcomers that are eligible there (their rank or
  // country gate, see destEligibleZoom), in priority order, wherever the pin and its name fit clear of the pins placed so
  // far, the country pills showing at that zoom and the selected spot. Zooming in only spreads pins apart, so a pin placed
  // at one zoom still fits at every closer one: a photo pin (and its name) that shows zoomed out persists zooming in, and
  // zooming back out removes pins in exactly the reverse order. Nothing in it depends on where the camera is, so panning
  // never changes which pins show. It is recomputed only when the selection or the visited set changes.
  // The plan keeps destination pins clear of the selected spot, but re-planning every destination at every zoom (~50 ms)
  // in the very commit that mounts the spot sheet held its slide-in back: the spot it plans around follows the selection
  // once the sheet has slid in (PLAN_SPOT_DELAY_MS), and at once when the selection is cleared.
  const [planSpot, setPlanSpot] = useState<Spot | null>(null);
  useEffect(() => {
    if (!selectedSpot) { setPlanSpot(null); return; }
    const t = setTimeout(() => setPlanSpot(selectedSpot), PLAN_SPOT_DELAY_MS);
    return () => clearTimeout(t);
  }, [selectedSpot]);
  // A destination tap's flight in keeps planning for the selection before the tap until its handoff (destTapHandoff):
  // re-planning at the tap, for the destination now selected, switched pins all over the country between photo pins and
  // dots at the old zoom, before the camera had moved. By the handoff the camera is close in, and the new plan lands
  // together with the destination's own switch to its spots.
  const tapHeld = destTapPlan && selectedDest?.id === destTapPlan.destId && destTapHandoff === null ? destTapPlan.from : null;
  const destPlanCountry = tapHeld ? tapHeld.country : planCountry;
  const destPlanDest = tapHeld ? tapHeld.dest : planDest;
  const destPhotoPlan = useMemo(() => cachedDestPlan(destPlanCountry, destPlanDest, navTarget ? null : planSpot, visitIndex),
    [destPlanCountry, destPlanDest, planSpot, navTarget, visitIndex]);
  // The same plan with nothing selected: what the spot plan keeps clear of, so selecting or closing never re-plans spots.
  const baseDestPhotoPlan = useMemo(() => cachedDestPlan(null, null, null, visitIndex), [visitIndex]);
  // Prewarm: once a destination or spot sheet has settled, plan the context its back pill lands on (the destination's
  // country; a spot's destination, with and without its country, as either can be selected) off the transition, so the
  // swap's render finds it in the cache. A plain timer: the map always has an animation registered, so
  // InteractionManager's "after interactions" never comes.
  useEffect(() => {
    const targets: [{ countryCode: string } | null, Destination | null][] =
      selectedSpot && selectedDest ? [[{ countryCode: selectedDest.countryCode }, selectedDest], [null, selectedDest]]
      : selectedDest ? [[{ countryCode: selectedDest.countryCode }, null]]
      : [];
    if (!targets.length) return;
    const t = setTimeout(() => { for (const [c, d] of targets) cachedDestPlan(c, d, null, visitIndex); }, 700);
    return () => clearTimeout(t);
  }, [selectedSpot, selectedDest, visitIndex]);
  // The plan at the current zoom: photoIds show now (spot planning keeps clear of them). dataIds, the pin layers' data, is
  // every planned pin whatever the zoom (each waits, transparent, in its tier's layer), so zooming never changes the data:
  // reloading the layers' data as pins joined it ahead of their gates made every pin flash.
  const destPinPlan = useMemo(() => {
    const photoIds = new Set<string>(), dataIds = new Set<string>();
    const ladder = destLadder();
    for (const [id, i] of destPhotoPlan.pinAt) {
      if ((i < 0 ? -Infinity : ladder[i]) <= handoffZoom + ZOOM_EPSILON) photoIds.add(id);
      dataIds.add(id);
    }
    destLabelHitRef.current = { pxPerDegLng: 1, rects: [] };   // names are native symbols: they take taps themselves
    return { photoIds, dataIds, labelHiddenIds: new Set<string>(), priority: destPhotoPlan.priority, fadeTier: destPhotoPlan.fadeTier, nameTier: destPhotoPlan.nameTier };
  }, [destPhotoPlan, handoffZoom]);

  // Stamps are rendered via CircleLayer (not MarkerView) so Mapbox renders all of them
  // regardless of proximity. Every filter-passing destination gets a stamp — INCLUDING ones
  // currently promoted to photo pins: the opaque photo circle simply covers its own stamp,
  // so a promotion or demotion is a pure photo fade-in/out over a continuously-present dot,
  // with no frame where the destination has no marker at all.
  //
  // Appearance is governed by a NATIVE zoom-interpolated, RANK-STAGGERED opacity fade (see
  // the CircleLayer style below), not by feature-list membership — the most prominent
  // destinations' dots materialize first as the user zooms in from world view, each lower
  // tier following ~0.6 zoom levels later, so the map populates gradually in order of
  // prominence rather than every dot blinking in at one shared boundary. Each feature
  // carries its fade `tier` (1 = earliest); saved destinations get a one-tier head start,
  // and the selected country's own destinations always use tier 1.
  // Destinations the camera is currently "inside" at spot zoom (within their own spot
  // spread — see DEST_SPOT_RADIUS). Their markers vanish entirely: with their spot pins on
  // screen, a parent marker among its own children is clutter, and a demoted dot would
  // wrongly read as ranking below the spots. Deliberately camera-centre-dependent (unlike
  // the pan-invariant pin plans) — it's a single local rule active only at spot zoom, and
  // the FadePin/exit system turns boundary crossings into cross-fades rather than flicker.
  const zoomedIntoDestIdsRaw = useMemo(() => {
    const ids = new Set<string>();
    if (region.latitudeDelta >= SPOT_THRESHOLD) return ids;
    const cosLat = Math.cos((region.latitude * Math.PI) / 180);
    for (const d of DESTINATIONS) {
      const radius = DEST_SPOT_RADIUS[d.id];
      if (radius === undefined) continue;
      const dLat = d.coordinates.latitude - region.latitude;
      const dLng = (d.coordinates.longitude - region.longitude) * cosLat;
      // Only once its spots are on the map (from its own default zoom — see visibleSpots): a destination with a small
      // span (Hanmer Springs, 15 km) was hidden as soon as the camera was over it at the coarse SPOT_THRESHOLD, well
      // before its spots appeared, leaving a zoom band with neither its pin nor its spots.
      if (Math.hypot(dLat, dLng) < radius && isPastDestDefaultZoom(d.id, handoffZoom)) ids.add(d.id);
    }
    // The SELECTED destination is hidden for as long as its spot pins are showing, wherever the
    // camera is: it now opts out of Mapbox's marker collision (so it can persist zooming out), and
    // that same collision pass used to be what quietly hid it once its spots overlapped it. Its spots show from its own
    // default zoom, so zoomed out beyond that its pin comes back rather than leaving the area empty.
    if (planDest && DEST_SPOT_RADIUS[planDest.id] !== undefined && isPastDestDefaultZoom(planDest.id, handoffZoom)) ids.add(planDest.id);
    return ids;
  }, [region.latitude, region.longitude, region.latitudeDelta, planDest, handoffZoom]);
  const zoomedIntoDestIds = useStableSet(zoomedIntoDestIdsRaw);

  // Destinations the camera is at or past the own default view for (the depth
  // fitDestinationDefaultView lands on): their pin/dot never shows at or past that point,
  // selected or not — the spot pins take over AT that same landing position, not only once
  // zoomed in further still (see isPastDestDefaultZoom).
  const zoomedPastDefaultIdsRaw = useMemo(() => {
    const ids = new Set<string>();
    for (const d of DESTINATIONS) {
      if (isPastDestDefaultZoom(d.id, handoffZoom)) ids.add(d.id);
    }
    return ids;
  }, [handoffZoom]);
  const zoomedPastDefaultIds = useStableSet(zoomedPastDefaultIdsRaw);
  const hiddenDestIdsRaw = useMemo(() => {
    if (zoomedPastDefaultIds.size === 0) return zoomedIntoDestIds;
    const ids = new Set(zoomedIntoDestIds);
    zoomedPastDefaultIds.forEach(id => ids.add(id));
    return ids;
  }, [zoomedIntoDestIds, zoomedPastDefaultIds]);
  const hiddenDestIds = useStableSet(hiddenDestIdsRaw);

  // Fade origin: the world-view boundary, whatever is selected. A selected country used to start its own dots at a wider
  // view (getCountryStampThreshold) and all on the first tier, so selecting it showed every one of its dots at once; they
  // now come in rank by rank at the same zooms as with nothing selected.
  const stampFadeBaseZoom = Math.max(0, latDeltaToZoom(WORLD_VIEW_LATDELTA) - 0.35);
  const STAMP_TIER_STEP = 0.6; // zoom levels between successive tiers' fade-ins

  // Highest tier currently switched on — a discrete step function of the camera zoom.
  // Tier n activates once the camera crosses stampFadeBaseZoom + (n-1)·STAMP_TIER_STEP.
  const activeStampTier = useMemo(() => (
    camZoom < stampFadeBaseZoom
      ? 0
      : Math.min(5, Math.floor((camZoom - stampFadeBaseZoom) / STAMP_TIER_STEP) + 1)
  ), [camZoom, stampFadeBaseZoom]);

  // A destination the camera has just zoomed OUT of (it was hidden — the camera was inside it at spot zoom — and is now
  // planned as a photo pin) must not show its stamp dot until that photo pin is actually mounted: the dot is a map
  // layer that appears at once, while the photo pin is a marker that mounts a render later and fades in, so the dot
  // used to show alone first. Tracked in render (not an effect) so there is no frame in between; cleared by an effect
  // once the pin is mounted, or immediately if it is no longer planned as a photo.
  const prevHiddenDestIdsRef = useRef(hiddenDestIds);
  const pendingRevealRef = useRef<Set<string>>(new Set());
  const [revealTick, setRevealTick] = useState(0);
  if (prevHiddenDestIdsRef.current !== hiddenDestIds) {
    for (const id of prevHiddenDestIdsRef.current) {
      if (!NATIVE_DEST_PINS && !hiddenDestIds.has(id) && destPinPlan.photoIds.has(id)) pendingRevealRef.current.add(id);
    }
    prevHiddenDestIdsRef.current = hiddenDestIds;
  }
  for (const id of pendingRevealRef.current) {
    if (!destPinPlan.photoIds.has(id) || hiddenDestIds.has(id)) pendingRevealRef.current.delete(id);
  }

  const lastStampRef = useRef<{ sig: string; value: GeoJSON.FeatureCollection<GeoJSON.Point> } | null>(null);
  // The destination kept off the map while a selected spot's camera flies in (spotFlightDestId): only while that spot,
  // still selected, belongs to it.
  const spotFlightHideId = spotFlightDestId && selectedSpot && spotDestination(selectedSpot)?.id === spotFlightDestId ? spotFlightDestId : null;
  const stampGeoJSON = useMemo(() => {
    const features: GeoJSON.Feature<GeoJSON.Point>[] = [];
    for (const dest of DESTINATIONS) {
      const saved = visitIndex.isDestVisited(dest.id);
      // Camera is inside this destination at spot zoom → no marker at all (its spot pins
      // represent it; see zoomedIntoDestIds).
      if (hiddenDestIds.has(dest.id)) continue;
      if (pendingRevealRef.current.has(dest.id)) continue;   // its photo pin is about to appear — no dot first
      if (dest.id === spotFlightHideId) continue;   // a selected spot's destination while the camera flies in (spotFlightDestId)
      // A tapped destination flying in (destTapPlan): no dot from the tap. Its photo pin fades out on the way in, a little
      // before it is hidden (handoff), and its dot showed through in that gap, before its spot pins came in.
      // A destination tapped as a dot (fromDot) keeps it: it has no photo pin on the way in (see nativeDestPins).
      if (destTapPlan && !destTapPlan.fromDot && destTapPlan.destId === dest.id && selectedDest?.id === dest.id) continue;
      const tier = Math.max(1, dest.rank - (saved ? 1 : 0));
      // Cull features more than one tier beyond the active one — purely so far-from-
      // visible dots can't swallow taps meant for the map. One tier of headroom stays
      // mounted (at opacity 0) so an incoming tier fades IN from an already-present
      // feature, and an outgoing one stays mounted long enough to fade OUT.
      if (tier > activeStampTier + 1) continue;
      features.push({
        type: 'Feature',
        id: dest.id,
        geometry: { type: 'Point', coordinates: [dest.coordinates.longitude, dest.coordinates.latitude] },
        properties: {
          id: dest.id,
          tier,
          color: visitIndex.isDestVisited(dest.id) ? VISITED_COLOR : '#6B7280',
        },
      });
    }
    // The same object unless a dot or its look changed: a new object re-sends the whole source to Mapbox, which re-places
    // every pin on the map, and this used to be rebuilt on every camera frame (every pin blinked out for a frame now and
    // then while zooming).
    const sig = features.map(f => `${f.id}|${f.properties!.tier}|${f.properties!.color}`).join(',');
    if (lastStampRef.current && lastStampRef.current.sig === sig) return lastStampRef.current.value;
    const value = { type: 'FeatureCollection' as const, features };
    lastStampRef.current = { sig, value };
    return value;
  }, [savedDestinations, visitIndex, planCountry, planDest, activeStampTier, hiddenDestIds, revealTick, selectedSpot, destTapPlan, selectedDest, spotFlightHideId]);
  const stampGeoJSONRef = useRef(stampGeoJSON);
  stampGeoJSONRef.current = stampGeoJSON;

  // Discrete tier activation + native style TRANSITION (not a continuous zoom
  // interpolation): the opacity expression only ever targets exactly 0 or 1 per dot, and
  // the 300ms circleOpacityTransition on the layer cross-fades a tier's dots whenever it
  // flips on or off. A continuous zoom-interpolated RAMP was tried first, but the camera
  // can settle anywhere inside a ramp, leaving dots stuck half-faded at rest — with
  // discrete targets every dot is always either fully solid or fully hidden once the
  // transition finishes, while zooming still reads as a staggered, gradual reveal.
  //
  // The THRESHOLD itself is evaluated against ['zoom'] — Mapbox's own native camera
  // zoom, re-evaluated every render frame by the native layer — rather than against
  // activeStampTier (a plain JS number re-derived from React state that only updates on
  // the throttled camera-changed callback, one React render behind the actual gesture).
  // That JS round-trip is exactly what made a fast pinch look laggier than Google Maps'
  // own icons, which fade purely off the native camera with no app-thread involvement at
  // all: this expression reproduces the same effect while keeping the crossfade itself at
  // its existing 300ms (circleOpacityTransition, unchanged) — only the trigger moment gets
  // faster, not the fade. activeStampTier is still used elsewhere (stampGeoJSON's own
  // culling of which features are even mounted, a coarser, less latency-sensitive decision
  // that still needs a real JS list to hand Mapbox).
  //
  // ['zoom'] can ONLY appear as the direct input to a top-level 'step'/'interpolate'
  // expression in the Mapbox style spec — nesting it inside a 'case'/comparison (as a first
  // attempt at this did) is an invalid expression, which silently made every dot transparent
  // instead of erroring. 'step' with one fixed zoom breakpoint per tier (the tier count is
  // capped at 5 — see activeStampTier's own Math.min) reproduces the same per-feature,
  // zoom-dependent threshold in the one form the spec actually allows: at each breakpoint,
  // the output is a 'case' over ['get','tier'] matching exactly what activeStampTier's own
  // JS formula would have computed for a camera sitting at that breakpoint.
  const stampOpacityExpr = useMemo(() => {
    const tierAtOrBelow = (n: number) => ['case', ['<=', ['get', 'tier'], n], 1, 0] as any;
    return [
      'step', ['zoom'],
      0,
      stampFadeBaseZoom,                        tierAtOrBelow(1),
      stampFadeBaseZoom + STAMP_TIER_STEP,      tierAtOrBelow(2),
      stampFadeBaseZoom + STAMP_TIER_STEP * 2,  tierAtOrBelow(3),
      stampFadeBaseZoom + STAMP_TIER_STEP * 3,  tierAtOrBelow(4),
      stampFadeBaseZoom + STAMP_TIER_STEP * 4,  tierAtOrBelow(5),
    ] as any;
  }, [stampFadeBaseZoom]);

  // All spots in the selected destination — the set the spot carousel pages through.
  const spotsInDest = useMemo(
    () => (selectedDest ? SPOTS.filter(s => spotParentKey(s) === selectedDest.id) : []),
    [selectedDest],
  );

  // The spots the spot sheet's carousel pages through: the selected spot's destination's, or just the spot itself when
  // it's standalone (it has no destination, so nothing to page through). Follows the SPOT, not selectedDest, which can
  // be a different destination the user came from.
  // The near context lives as long as the selected spot is its anchor or one of its neighbours (swiping the carousel,
  // or tapping one of their pins); selecting anything else, or closing, ends it. While it lasts, the sheet stays the
  // anchor's sheet even when the active card belongs to some destination.
  const nearCtxRef = useRef<NearContext | null>(null);
  if (!selectedSpot) nearCtxRef.current = null;
  else if (nearCtxRef.current?.spots.some(s => s.id === selectedSpot.id)) { /* keep */ }
  else nearCtxRef.current = selectedSpot.destinationId ? null : nearContextFor(selectedSpot);
  const nearCtx = nearCtxRef.current;
  const spotBackPeekOn = !!selectedSpot && !!selectedDest && !nearCtx;
  const selectedSpotDestId = selectedSpot?.destinationId;
  const carouselSpots = useMemo(
    () => nearCtx ? nearCtx.spots
      : selectedSpotDestId ? destCarouselSpots(selectedSpotDestId) : selectedSpot ? [selectedSpot] : [],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [nearCtx, selectedSpotDestId, selectedSpotDestId ? null : selectedSpot?.id],
  );

  // What the breadcrumb names as "where you are": the selected destination under its country, or — for a standalone spot
  // (and its district carousel), which has no destination — its country alone (`standalone`), with no second segment.
  const crumb = ((): { name: string; country: string; countryCode: string; standalone: boolean; countryOnly?: boolean } | null => {
    if (selectedSpot && (!selectedSpot.destinationId || nearCtx)) {
      const countryCode = spotCountryCode(selectedSpot), country = spotCountry(selectedSpot);
      return countryCode && country ? { name: selectedSpot.name, country, countryCode, standalone: true } : null;
    }
    return selectedDest ? { name: selectedDest.name, country: selectedDest.country, countryCode: selectedDest.countryCode, standalone: false } : null;
  })();
  const crumbRef = useRef(crumb);
  crumbRef.current = crumb;
  // With only a country selected there is no `crumb` (the bar shows the country's own black pill), so a freeze must
  // keep the country itself (`countryOnly`): freezing `null` let the new destination's crumb show mid-fade, a flash of
  // "Country | Destination" when a destination was tapped from the country sheet at bottom-screen.
  const crumbCountryRef = useRef(selectedCountry);
  crumbCountryRef.current = selectedCountry;
  const shownCrumb = frozenCrumb ?? crumb;
  const crumbCountry = shownCrumb?.countryOnly ? shownCrumb : selectedCountry;
  // Fades the breadcrumb out as it is (see crumbFrozenRef) when another destination is tapped while it shows at
  // bottom-screen: the new destination opens at half-screen, where there is none. Snapping it off, or easing it out while
  // it already named the new destination and its arrow reset, read as a flash. Then its inputs are set for half-screen.
  const fadeCrumbForNewSelection = useCallback(() => {
    frozenCrumbFadeRef.current = true;
    crumbFrozenRef.current = true;
    const c = crumbCountryRef.current;
    setFrozenCrumb(crumbRef.current
      ?? (c ? { name: '', country: c.country, countryCode: c.countryCode, standalone: false, countryOnly: true } : null));
    sheetCollapsedSV.value = withTiming(1, { duration: CRUMB_SWAP_FADE_MS, easing: Easing.out(Easing.quad) });
    // Ended by a timer, not the fade's own callback: the new sheet reports its half-screen snap as it mounts, which
    // restarts sheetCollapsedSV's animation, so that callback ran unfinished and the breadcrumb stayed frozen on the old
    // destination.
    if (crumbFadeTimerRef.current) clearTimeout(crumbFadeTimerRef.current);
    crumbFadeTimerRef.current = setTimeout(() => { crumbFadeTimerRef.current = null; endCrumbFade(); }, CRUMB_SWAP_FADE_MS + 20);
  }, []);
  // An X close: the breadcrumb fades out at the tap, as it is, while the sheet slides off. Left to the close, it stayed up
  // while the camera zoomed out, its return arrow opening (the camera leaving the destination), and only then faded.
  const fadeCrumbForClose = useCallback(() => {
    crumbFrozenRef.current = true;
    setFrozenCrumb(crumbRef.current);
    Animated.timing(breadcrumbAnim, { toValue: 0, duration: CRUMB_SWAP_FADE_MS, easing: RNEasing.out(RNEasing.quad), useNativeDriver: true }).start();
  }, [breadcrumbAnim]);
  const endCrumbFade = useCallback(() => {
    frozenCrumbFadeRef.current = false;
    crumbFrozenRef.current = false;
    setFrozenCrumb(null);
    crumbPeekSV.value = 0;
    returnPromptProgress.value = 0; returnPromptVisibleRef.current = false;
    destReturnPromptProgress.value = 0; destReturnPromptVisibleRef.current = false;
  }, []);
  const visibleSpots = useMemo(() => {
    // Coarse OUTER gate: is the camera at or past ANY destination's own default zoom at all?
    // (MIN_DEST_ZOOM_LEVEL is the loosest of the 45 — the earliest any destination's spots
    // could possibly need to appear.) It does NOT by itself decide any individual spot's
    // visibility — that's each destination's OWN threshold, applied per-spot below
    // (isPastDestDefaultZoom for spotsInDest, and per spot for others) — so a tighter
    // destination doesn't show its pins early just because some other, wider one is already
    // past ITS OWN threshold.
    const belowSpotZoom = handoffZoom >= Math.min(MIN_DEST_ZOOM_LEVEL, MIN_SPOT_REVEAL_ZOOM) - ZOOM_EPSILON;

    // While a destination is selected — its own sheet open, or drilled into one of its
    // spots — show that destination's full, small, static spot set rather than a live
    // camera-viewport bbox query. A bbox tied to the live pan/zoom produces a brand-new
    // render array on every throttled camera frame, and fitSpotView deliberately centres the
    // camera SOUTH of the selected spot (so the spot lands in the visible top-half window
    // above the sheet, not at the screen's true optical centre) — once that settles, the
    // spot can end up outside the bbox's own padding and silently drop out of the set. Same
    // pan-invariance fix already applied to destination pins (see the NOTE above
    // stampGeoJSON) — a destination's spot count is small enough that this is free.
    //
    // That static set is only for the SELECTED destination's own spots. Spots of any other
    // destination the camera has since moved over still come from the viewport query and are
    // appended, so zooming into a neighbouring destination while one is selected shows ITS pins
    // too rather than leaving that area bare.
    // The selected spot itself is added back below whatever else this decides, so it stays on the
    // map at any zoom.
    // Short of the spot zoom cutoff only the selected spot persists — not its whole destination's set.
    if (!belowSpotZoom) return selectedSpot ? [selectedSpot] : [];

    // The SELECTED destination's own spots show AT AND PAST its own default zoom (the exact
    // landing position fitDestinationDefaultView flies to) — same threshold that hides its own
    // destination pin (see zoomedPastDefaultIds/isPastDestDefaultZoom), so the two switch over
    // together with no gap and no overlap. belowSpotZoom above is only the coarse outer gate
    // (loosened for OTHER, possibly-wider destinations) and must not let a tighter selected
    // destination's pins appear early just because something else passed that outer check.
    const selectedBelowOwnZoom = !!selectedDest && isPastDestDefaultZoom(selectedDest.id, handoffZoom);

    const others: Spot[] = [];
    {
      const { latitude, longitude } = region;
      const latitudeDelta = region.latitudeDelta * closeViewScale, longitudeDelta = region.longitudeDelta * closeViewScale;
      const pad = 0.15;
      const minLat = latitude - latitudeDelta * (0.5 + pad);
      const maxLat = latitude + latitudeDelta * (0.5 + pad);
      const minLng = longitude - longitudeDelta * (0.5 + pad);
      const maxLng = longitude + longitudeDelta * (0.5 + pad);
      for (const s of SPOTS) {
        if (selectedDest && spotParentKey(s) === selectedDest.id) continue;
        // Each OTHER destination's spots only show at and past THAT destination's own default
        // zoom — same reasoning as selectedBelowOwnZoom above, just per-spot since there's no
        // single "selected" destination to read the threshold from here.
        // (Or earlier, for a spot far enough out from its destination — see SPOT_REVEAL_ZOOM_BY_ID.)
        if (!isSpotRevealed(s, handoffZoom)) continue;
        const { latitude: lat, longitude: lng } = s.coordinates;
        if (lat >= minLat && lat <= maxLat && lng >= minLng && lng <= maxLng) others.push(s);
      }
    }
    // Short of its own default zoom, the selected destination still shows its outlying spots (see isSpotRevealed).
    const result = selectedDest
      ? [...(selectedBelowOwnZoom ? spotsInDest : spotsInDest.filter(sp => isSpotRevealed(sp, handoffZoom))), ...others]
      : others;
    // A near context's carousel spots all get pins, so each card it settles on has its pin on the map.
    if (nearCtx) for (const sp of nearCtx.spots) if (!result.some(r => r.id === sp.id)) result.push(sp);
    if (selectedSpot && !result.some(sp => sp.id === selectedSpot.id)) result.push(selectedSpot);
    return result;
  }, [region, handoffZoom, closeViewScale, selectedSpot, selectedDest, spotsInDest, nearCtx]);
  // Exit-fade tracking for spot pins (same treatment as pills/photos): pins leaving the
  // set linger for PIN_EXIT_MS fading out, new ones mount at 0 and fade in.
  // Which revealed spots get a full photo pin and which collapse to a dot. Spots are taken in priority order (the selected
  // spot and a near carousel's spots first, then visited ones, then the most important by their place in their
  // destination's list) and a spot keeps its photo pin only if it still has room: its pin must not overlap a pin already
  // placed or a destination's photo pin and name on screen, and no more than MAX_SPOT_PINS pins draw at once. A spot
  // that fails either test — or is revealed before its destination's own zoom, see beforeOwnZoom — becomes a dot, which sits under the pins and lives exactly as long as the pin would have. The
  // spots already holding a pin are placed before any newcomer, so zooming never swaps pins and small pins back and forth.
  // The visible span the label plan of the selected spot works in: the live view, or during a close the live view scaled
  // out to the close's target zoom (closeViewScale).
  const pinPlanLngDelta = useMemo(() => Math.min(
    region.longitudeDelta * closeViewScale,
    SCREEN_W_GLOBAL * 360 / (256 * Math.pow(2, handoffZoom)),
  ), [region.longitudeDelta, closeViewScale, handoffZoom]);
  // Spot photo pins are a NATIVE symbol layer (spotPhotos), like the destination pins: Mapbox itself decides, every frame on
  // the render thread, which pins and names collide, and fades them in and out with the camera. The JS plan this replaces
  // (greedy boxes, a pin cap, React-driven mounts and fades) only caught up a render or more behind the camera, and a
  // close's zoom-out showed bare mini pins for about a second before the photo pins arrived. Every revealed spot is a
  // feature in the data (so nothing is added or removed mid-zoom); the photo layer draws it as a photo pin where it fits,
  // and the mini layer beneath shows the small pin wherever it does not. The selected spot stays a MarkerView.
  // Spot photo pins and names: planSpotPhotos (module level), against the destination plan with nothing selected, so a
  // selection never re-plans them. It runs once after the first render, off the selection path (and again only when
  // visits change); until then every spot shows its small pin.
  const [spotPhotoPlan, setSpotPhotoPlan] = useState<ReturnType<typeof planSpotPhotos> | null>(null);
  // Zoom bands for the spot photo pins and names (quarter levels, rounded down): each band is a layer whose min zoom is the
  // band, so Mapbox drops a photo pin to its small pin, and hides a name, on the frame a zoom-out passes it (see the
  // spotPhoto*/spotName* layers). The JS plan learned the zoom a render or more later, and on a fast zoom-out the photo
  // pins and names of the zooms the camera had left stayed up, piled together.
  const spotBands = useMemo(() => {
    const photoBy = new Map<string, string>(), nameBy = new Map<string, string>();
    const photo = new Set<number>(), name = new Set<number>();
    if (spotPhotoPlan) {
      for (const [id, z] of spotPhotoPlan.photoAt) {
        const pz = spotPhotoZoom(id, z), b = spotBand(pz);
        photo.add(b); photoBy.set(id, String(b));
        const nz = spotPhotoPlan.nameAt.get(id)?.z;
        // A name never outlasts its pin: its band is the later of the two.
        if (nz !== undefined) { const nb = spotBand(Math.max(nz, pz)); name.add(nb); nameBy.set(id, String(nb)); }
      }
    }
    const asc = (s: Set<number>) => [...s].sort((a, b) => a - b);
    return { photoBy, nameBy, photo: asc(photo), name: asc(name) };
  }, [spotPhotoPlan]);
  useEffect(() => {
    const t = setTimeout(() => setSpotPhotoPlan(planSpotPhotos(baseDestPhotoPlan, id => visitIndex.isSpotVisited(id))), 0);
    return () => clearTimeout(t);
  }, [baseDestPhotoPlan, visitIndex]);


  const spotPhotoSpecsRef = useRef<Map<string, SpotPhotoImageSpec>>(new Map());
  const spotPhotoSpecListRef = useRef<SpotPhotoImageSpec[]>([]);
  const spotImagesPendingRef = useRef(0);
  const [spotImagesTick, setSpotImagesTick] = useState(0);
  // Each new pin image is a view the UI thread snapshots; a batch of them in the frames right after a selection froze the
  // sheet's slide-in for ~130 ms (the sheet stalled, then jumped). So no new images are registered while a sheet slides in.
  const pinImagesHoldUntilRef = useRef(0);
  const pinImagesHoldKeyRef = useRef('');
  // See SPOT_GATHER_MS: until when a fade gathers, how many photo pins in view are due but still lack their photo, and when
  // the pins now waiting for a fade began waiting.
  const spotGatherUntilRef = useRef(0);
  const spotDueUnreadyRef = useRef(0);
  const spotWaitSinceRef = useRef(0);
  const selectionKey = `${selectedDest?.id ?? ''}|${selectedSpot?.id ?? ''}`;
  // Set during the render that changes the selection (an effect would run after it, too late for that render's pass).
  if (selectionKey !== pinImagesHoldKeyRef.current) {
    pinImagesHoldKeyRef.current = selectionKey;
    pinImagesHoldUntilRef.current = Date.now() + PIN_IMAGE_HOLD_MS;
    spotGatherUntilRef.current = Date.now() + SPOT_GATHER_WINDOW_MS;
  }
  // The pass the hold postponed runs as soon as it ends.
  useEffect(() => {
    const t = setTimeout(() => setSpotImagesTick(n => n + 1), PIN_IMAGE_HOLD_MS + 20);
    return () => clearTimeout(t);
  }, [selectionKey]);
  // The pin images holding their photo (see SpotPhotoImages' onReady): until then a spot keeps its small pin, not a grey disc.
  const spotPhotoReadyRef = useRef<Set<string>>(new Set());
  const spotReadyTimerRef = useRef<(() => void) | null>(null);
  // A spot's photo pin fades in over its small pin whenever it starts showing: its photo arriving, or the camera zooming in
  // past its photo zoom again after zooming out. A symbol can't fade by itself here (new symbols appear at full
  // opacity, and a layer's opacity only transitions as a whole), so the pins ready together are drawn for a moment by their
  // own layers (spotFadeLayers), which start transparent and fade as one while the small pins under them fade out, then move
  // to their usual layers:
  //   fade layers reset -> SPOT_FADE_RESET_MS -> data goes in (transparent) -> SPOT_FADE_DATA_MS -> fade -> SPOT_FADE_MS
  //   -> back in their bands -> SPOT_FADE_SETTLE_MS -> the next fade
  // The reset comes first, on its own: Mapbox can draw a source's new data before a layer's new style, so a reset made in
  // the same render as the data showed the next pins at full opacity for a frame (left over from the last fade), then
  // dropped them to nothing, then faded them in, a flash (Caroline Bay, opening Timaru).
  // The reset waits for the next fade, so a move back to the bands that reaches the map late never shows the small pin again
  // or hides the photo. Pins due during a fade wait for the next one.
  // Spot ids: due to show their photo but still drawn as small pins (waiting), fading in (fading), and settled (shown). A
  // pin that stops being due (zoomed out past its photo zoom) leaves `shown`, so it fades in again next time.
  const spotFadeWaitingRef = useRef<Set<string>>(new Set());
  const spotFadingRef = useRef<Set<string>>(new Set());
  const spotShownRef = useRef<Set<string>>(new Set());
  const spotReadyTickRef = useRef<(() => void) | null>(null);
  const [spotFadeOn, setSpotFadeOn] = useState(false);
  const spotFadeOnRef = useRef(false);
  const runSpotFade = useCallback(() => {
    spotReadyTimerRef.current = null;
    const wait = pinImagesHoldUntilRef.current - Date.now();
    const later = (ms: number, next: () => void) => { spotReadyTimerRef.current = pumpedTimeout(next, ms); };
    if (wait > 0) return later(wait, runSpotFade);   // not while a sheet slides in
    if (!spotFadeWaitingRef.current.size) {
      // Idle after a fade has settled (its pins are in their usual layers): put the fade layers back to transparent NOW, so the next
      // batch finds them already reset. Resetting only once the next batch was due left its data 80-150 ms behind the reset, and when
      // the map applied the reset late the new pins drew at the old full opacity for a frame, vanished, then faded in (the flicker).
      if (spotFadeOnRef.current && !spotFadingRef.current.size) { spotFadeOnRef.current = false; setSpotFadeOn(false); }
      return;
    }
    // Soon after a selection, wait a little for the photo pins in view still loading, so they all fade in together. Each
    // fade takes ~0.76 s, and a pin ready a moment after one started waited for the next: Brisbane's came in three waves.
    const now = Date.now();
    if (spotDueUnreadyRef.current > 0 && now < spotGatherUntilRef.current && now - (spotWaitSinceRef.current || now) < SPOT_GATHER_MS) {
      return later(SPOT_GATHER_POLL_MS, runSpotFade);
    }
    if (spotFadeOnRef.current) { spotFadeOnRef.current = false; setSpotFadeOn(false); return later(SPOT_FADE_RESET_MS, runSpotFade); }
    spotWaitSinceRef.current = 0;
    spotFadingRef.current = spotFadeWaitingRef.current;
    spotFadeWaitingRef.current = new Set();
    setSpotImagesTick(n => n + 1);
    later(SPOT_FADE_DATA_MS, () => {
      spotFadeOnRef.current = true;
      setSpotFadeOn(true);
      later(SPOT_FADE_MS, () => {
        for (const id of spotFadingRef.current) spotShownRef.current.add(id);
        spotFadingRef.current = new Set();
        setSpotImagesTick(n => n + 1);
        later(SPOT_FADE_SETTLE_MS, runSpotFade);
      });
    });
  }, []);
  // An image ready: the next pass (batched, SPOT_READY_BATCH_MS) finds its pin due and queues its fade.
  const handleSpotPhotoReady = useCallback((name: string) => {
    // Once only: PinPhoto's failsafe reports a pin with a subject crop as shown again 1.5 s after it mounts.
    if (spotPhotoReadyRef.current.has(name)) return;
    spotPhotoReadyRef.current.add(name);
    if (!spotReadyTickRef.current) spotReadyTickRef.current = pumpedTimeout(() => { spotReadyTickRef.current = null; setSpotImagesTick(n => n + 1); }, SPOT_READY_BATCH_MS);
  }, []);
  const lastSpotShapeRef = useRef<{ sig: string; specs: SpotPhotoImageSpec[]; value: any } | null>(null);
  const spotPhotoPrevRef = useRef<Set<string>>(new Set());
  // A close is planning at its target (closeTarget): see the band properties below.
  const spotGatesOff = closeTarget !== null;
  // The spot the pins draw as selected: none from an X close's tap (navTargetRef, heading to nothing selected). The selection
  // itself is only cleared once the sheet has slid off, which comes late while the camera zooms out, and the selected spot
  // stayed up as a photo pin until the camera had landed. From the tap it is planned like any other spot at the close's
  // target view, with the rest of the pins.
  const pinSpot = navTargetRef.current && navTargetRef.current.to.spot === null && navTargetRef.current.from.spot === selectedSpot?.id
    ? null : selectedSpot;
  const nativeSpotPins = useMemo(() => {
    const must = new Set<string>();
    if (nearCtx) for (const sp of nearCtx.nearest.slice(0, NEAR_PINNED_SPOTS + 1)) must.add(sp.id);
    // Draw and data order: spotPhotoPlan's priority (a near carousel's spots first).
    const rank = (sp: Spot) => (must.has(sp.id) ? -1_000_000 : 0) + (spotPhotoPlan?.sortOf.get(sp.id) ?? 0);
    const specs = spotPhotoSpecsRef.current;
    const sorted = visibleSpots.filter(sp => sp.id !== pinSpot?.id).sort((x, y) => rank(x) - rank(y));
    let added = false, fresh = 0;
    const features: GeoJSON.Feature<GeoJSON.Point>[] = [];
    // Which spots get a photo pin, as before the native layer: a spot already holding its photo goes first (so pins don't
    // swap back and forth), then by rank; each takes its photo only clear of the photo pins already placed and of the
    // destination photo pins (with their names) on screen. Every other revealed spot gets its small pin, which is always
    // drawn (as before), so no small pin is lost under a neighbour's photo or name in a dense destination like Sydney.
    // Which spots show their photo, and their name, at this zoom: spotPhotoPlan's zooms (never the viewport).
    // A near carousel's pinned spots always show their photo.
    const photoPlan = new Set<string>();
    for (const sp of sorted) if (must.has(sp.id) || (spotPhotoPlan?.photoAt.get(sp.id) ?? Infinity) <= handoffZoom + ZOOM_EPSILON) photoPlan.add(sp.id);
    // A selected spot's pin and name are drawn over the native layer; any other spot whose name would run into them drops
    // its name (its pin stays), so a stronger neighbour's name never shows through behind the spot you picked.
    // Screen geometry at the planned scale (as spotLabelPlan): y grows downward; the native pin image's tip sits 2 pt above
    // the coordinate, its bubble centre about 26 pt above, and its name is offset 1.5 em (18 pt) to one side.
    type Box = { l: number; r: number; t: number; b: number };
    const pxPerDegLng = SCREEN_W_GLOBAL / pinPlanLngDelta;
    const labelBox = (sp: Spot, side: 'left' | 'right', gap: number): Box => {
      const m = mercatorPx(sp.coordinates.longitude, sp.coordinates.latitude, pxPerDegLng), x = m.x, cy = -m.y - 26;
      const lines = spotLabelLines(sp.name), w = Math.max(...lines.map(l => l.length)) * 6.6 + 4, h = lines.length * SPOT_LABEL_LINE_H;
      const l = side === 'left' ? x - gap - w : x + gap;
      return { l, r: l + w, t: cy - h / 2, b: cy + h / 2 };
    };
    const blockers: Box[] = [];
    if (pinSpot) {
      const m = mercatorPx(pinSpot.coordinates.longitude, pinSpot.coordinates.latitude, pxPerDegLng), x = m.x, y = -m.y;
      blockers.push({ l: x - SPOT_PIN_SIZE / 2 - 2, r: x + SPOT_PIN_SIZE / 2 + 2, t: y - SPOT_PIN_SIZE - 12, b: y });
      blockers.push(labelBox(pinSpot, spotPhotoPlan?.nameAt.get(pinSpot.id)?.side ?? 'left', SPOT_PIN_SIZE / 2 + SPOT_LABEL_GAP));
    }
    // A spot whose photo pin would sit under the selected pin or its name is drawn as its small pin instead.
    const pinHitsSelected = (sp: Spot) => {
      if (!blockers.length) return false;
      const m = mercatorPx(sp.coordinates.longitude, sp.coordinates.latitude, pxPerDegLng), x = m.x, y = -m.y;
      const b = { l: x - SPOT_PIN_SIZE / 2 - 2, r: x + SPOT_PIN_SIZE / 2 + 2, t: y - SPOT_PIN_SIZE - 12, b: y - 2 };
      return blockers.some(o => b.l < o.r && b.r > o.l && b.t < o.b && b.b > o.t);
    };
    const hitsSelected = (sp: Spot) => {
      if (!blockers.length) return false;
      const b = labelBox(sp, spotPhotoPlan?.nameAt.get(sp.id)?.side ?? 'right', 18);
      return blockers.some(o => b.l < o.r + 2 && b.r > o.l - 2 && b.t < o.b + 2 && b.b > o.t - 2);
    };
    // A spot revealed ahead of its destination's own default zoom stays a small pin until its own photo zoom.
    const isEarly = (sp: Spot) => {
      const photoZoom = SPOT_PHOTO_ZOOM_BY_ID[sp.id];
      return !must.has(sp.id) && photoZoom !== undefined && handoffZoom < photoZoom - ZOOM_EPSILON;
    };
    // Register the pin images that are about to be drawn (an unregistered image is placed invisibly, and the pin then pops
    // in): only the spots that show their photo now, most important first, a small batch per pass. Each image is a small
    // view rnmapbox snapshots, so a big batch blocked the map for ~150 ms; what is left over is registered by the next pass,
    // a frame later (spotImagesPendingRef), instead of waiting for the next pan or zoom as before.
    let pending = 0;
    const holdImages = Date.now() < pinImagesHoldUntilRef.current;
    for (const sp of sorted) {
      if (!photoPlan.has(sp.id) || isEarly(sp)) continue;
      const visited = visitIndex.isSpotVisited(sp.id);
      const img = spotPhotoImageName(sp.id, visited);
      if (specs.has(img)) continue;
      if (fresh < MAX_NEW_SPOT_IMAGES && !holdImages) { specs.set(img, { name: img, spot: sp, visited }); added = true; fresh++; }
      else pending++;
    }
    // A destination tap's flight in (destTapPlan): the images of the spot pins it will switch to, its neighbours' in view
    // included, are made during the flight, so those pins arrive with their photos instead of as small pins that then fade
    // into photos one by one.
    if (destTapPlan && spotPhotoPlan && selectedDest?.id === destTapPlan.destId) {
      const t = destTapPlan.target + ZOOM_EPSILON;
      for (const sp of destTapPlan.spots) {
        const z = spotPhotoPlan.photoAt.get(sp.id);
        if (z === undefined || spotPhotoZoom(sp.id, z) > t || (SPOT_PHOTO_ZOOM_BY_ID[sp.id] ?? -Infinity) > t) continue;
        const visited = visitIndex.isSpotVisited(sp.id);
        const img = spotPhotoImageName(sp.id, visited);
        if (specs.has(img)) continue;
        if (fresh < MAX_NEW_SPOT_IMAGES && !holdImages) { specs.set(img, { name: img, spot: sp, visited }); added = true; fresh++; }
        else pending++;
      }
    }
    spotImagesPendingRef.current = holdImages ? 0 : pending;   // while held, the hold's own timer runs the next pass
    // A spot's image that holds its photo, or '' while none does. A spot just ticked as visited keeps its old ring until the
    // new image is ready, rather than dropping to its small pin for a moment.
    const readyImage = (id: string, visited: boolean) => {
      const ready = spotPhotoReadyRef.current, img = spotPhotoImageName(id, visited), other = spotPhotoImageName(id, !visited);
      return ready.has(img) ? img : ready.has(other) ? other : '';
    };
    // Which pins draw their photo: due (planned, image ready) and shown or fading in; a due pin not yet either waits for the
    // next fade as a small pin (see runSpotFade). A ticked spot's ring change keeps it shown: `shown` is by spot.
    const shown = spotShownRef.current, fading = spotFadingRef.current, waiting = spotFadeWaitingRef.current;
    const nowDue = new Set<string>();
    let dueUnready = 0;
    for (const sp of sorted) {
      const visited = visitIndex.isSpotVisited(sp.id);
      const loaded = readyImage(sp.id, visited);
      const early = isEarly(sp);
      let img = '';
      if (!loaded && !early && photoPlan.has(sp.id) && !pinHitsSelected(sp)) dueUnready++;
      if (loaded && !early && photoPlan.has(sp.id) && !pinHitsSelected(sp)) {
        nowDue.add(sp.id);
        if (shown.has(sp.id) || fading.has(sp.id)) img = loaded; else waiting.add(sp.id);
      }
      features.push({
        type: 'Feature',
        id: sp.id,
        geometry: { type: 'Point', coordinates: [sp.coordinates.longitude, sp.coordinates.latitude] },
        properties: {
          id: sp.id,
          mini: visited ? SPOT_MINI_PIN_VISITED : SPOT_MINI_PIN_UNVISITED,
          img,
          label: photoPlan.has(sp.id) && (spotPhotoPlan?.nameAt.get(sp.id)?.z ?? Infinity) <= handoffZoom + ZOOM_EPSILON && !hitsSelected(sp) ? spotLabelLines(sp.name).join('\n') : '',
          side: spotPhotoPlan?.nameAt.get(sp.id)?.side ?? 'right',
          sort: rank(sp),
          // Zoom bands (spotBands); a near carousel's pinned spots, which always show their photo, are never gated ('a').
          // During a close (spotGatesOff) every pin is drawn by the ungated 'a' layers: the plan already holds only the pins
          // of the close's target view, and its fly-to can dip below their bands' zooms on the way. That used to be done by
          // setting every band layer's min zoom to 0 for the close and back afterwards, and each of those layer changes is
          // a full Mapbox updateLayer on the main thread: with dozens of band layers, ~300 ms frozen at the tap and again
          // as the close ended. Moving the pins in the data costs nothing extra (the data changes at those moments anyway).
          pb: img && fading.has(sp.id) ? 'fade' : spotGatesOff || must.has(sp.id) ? 'a' : spotBands.photoBy.get(sp.id) ?? 'a',
          rb: spotGatesOff || must.has(sp.id) || SPOT_REVEAL_ZOOM_BY_ID[sp.id] === undefined ? 'a' : String(spotBand(SPOT_REVEAL_ZOOM_BY_ID[sp.id])),
          nb: img && fading.has(sp.id) ? 'fade' : spotGatesOff || must.has(sp.id) ? 'a' : spotBands.nameBy.get(sp.id) ?? 'a',
        },
      });
    }
    // The selected spot, drawn by the map in its own layers above every other spot pin (spotSelected*), with its name and
    // an accent outline over it (spotSelectedRing). It used to be swapped for an on-screen marker, which loaded its own photo (a grey
    // disc while it did), trailed the map in a camera move, drew its name in another font, and arrived a render or more
    // after the selection. Its photo is registered here if it was not (a spot shown as a small pin), and shown once it is.
    if (pinSpot) {
      const visited = visitIndex.isSpotVisited(pinSpot.id);
      const img = spotPhotoImageName(pinSpot.id, visited);
      const selImg = readyImage(pinSpot.id, visited);
      // Drawn at once (it is the spot just picked); kept shown, so it doesn't fade in again when it is deselected.
      if (selImg) { nowDue.add(pinSpot.id); shown.add(pinSpot.id); }
      if (!specs.has(img) && !holdImages) { specs.set(img, { name: img, spot: pinSpot, visited }); added = true; }
      // The carousel's neighbours (two either side) get their photos registered ahead, so swiping to one finds its pin
      // image ready: a spot that was only a small pin used to show its blue glow first and its photo pin a moment later.
      const ci = carouselSpots.findIndex(s => s.id === pinSpot.id), cn = carouselSpots.length;
      if (ci >= 0 && cn > 1 && !holdImages) {
        for (const k of [1, -1, 2, -2]) {
          const nb = carouselSpots[(((ci + k) % cn) + cn) % cn];
          if (nb.id === pinSpot.id || fresh >= MAX_NEW_SPOT_IMAGES) continue;
          const nv = visitIndex.isSpotVisited(nb.id), nimg = spotPhotoImageName(nb.id, nv);
          if (!specs.has(nimg)) { specs.set(nimg, { name: nimg, spot: nb, visited: nv }); added = true; fresh++; }
        }
      }
      features.push({
        type: 'Feature',
        id: pinSpot.id,
        geometry: { type: 'Point', coordinates: [pinSpot.coordinates.longitude, pinSpot.coordinates.latitude] },
        properties: {
          id: pinSpot.id,
          mini: visited ? SPOT_MINI_PIN_VISITED : SPOT_MINI_PIN_UNVISITED,
          img: selImg,
          label: spotLabelLines(pinSpot.name).join('\n'),
          side: spotPhotoPlan?.nameAt.get(pinSpot.id)?.side ?? 'left', sort: -2_000_000,
          sel: 1,
          vis: visited ? 1 : 0,   // the selected outline's tick (spotSelectedRing)
        },
      });
    }
    for (const id of [...shown]) if (!nowDue.has(id)) shown.delete(id);
    for (const id of [...waiting]) if (!nowDue.has(id)) waiting.delete(id);
    spotDueUnreadyRef.current = dueUnready;
    if (!waiting.size) spotWaitSinceRef.current = 0;
    else if (!spotWaitSinceRef.current) spotWaitSinceRef.current = Date.now();
    if (added) spotPhotoSpecListRef.current = [...specs.values()];
    spotPhotoPrevRef.current = new Set(features.filter(f => f.properties!.img).map(f => String(f.properties!.id)));
    // visibleSpots is rebuilt on every camera frame (it follows the live bounds), but its CONTENT rarely changes: hand the
    // native source the same shape object unless a feature or its look did, so a pan or zoom doesn't re-push the whole
    // collection to Mapbox each frame.
    const sig = features.map(f => `${f.properties!.id}|${f.properties!.img}|${f.properties!.mini}|${f.properties!.sort}|${f.properties!.label ? 1 : 0}|${f.properties!.side}|${f.properties!.sel ?? ''}|${f.properties!.pb === 'fade' ? 1 : 0}`).join(',');
    const last = lastSpotShapeRef.current;
    if (last && last.sig === sig && last.specs === spotPhotoSpecListRef.current) return last.value;
    const value = { shape: { type: 'FeatureCollection' as const, features }, specs: spotPhotoSpecListRef.current };
    lastSpotShapeRef.current = { sig, specs: spotPhotoSpecListRef.current, value };
    return value;
  }, [visibleSpots, pinSpot, nearCtx, visitIndex, handoffZoom, spotPhotoPlan, spotBands, pinPlanLngDelta, spotImagesTick, carouselSpots, spotGatesOff, destTapPlan, spotsInDest, selectedDest]);
  // Pins due to show their photo (spotFadeWaitingRef, see nativeSpotPins) start their fade, batched (SPOT_READY_BATCH_MS).
  // After every render, not on nativeSpotPins: the pass that queues pins whose photos have just become ready changes no
  // feature (they are still small pins), so it hands back the same shape object, and an effect keyed on it never ran:
  // Christchurch's 13 photo pins sat queued as small pins for good.
  useEffect(() => {
    if (spotFadeWaitingRef.current.size && !spotReadyTimerRef.current) spotReadyTimerRef.current = pumpedTimeout(runSpotFade, SPOT_READY_BATCH_MS);
  });
  // Another registration pass a frame later while photo pins are still waiting for their images (see nativeSpotPins).
  useEffect(() => {
    if (spotImagesPendingRef.current <= 0) return;
    const id = requestAnimationFrame(() => setSpotImagesTick(t => t + 1));
    return () => cancelAnimationFrame(id);
  }, [nativeSpotPins]);
  // Fetch the pin photos of the spots in view whose photo pins are coming up, so a zoom finds them ready: otherwise each
  // starts downloading only when its pin is due, and the spot waits as a small pin. (A tapped destination's are fetched at
  // the tap.) Most important first; loadPinPhoto puts any a pin is already waiting for ahead of these.
  const spotPrefetchViewRef = useRef({ region, zoom: handoffZoom });
  spotPrefetchViewRef.current = { region, zoom: handoffZoom };
  const spotPrefetchTimerRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!spotPhotoPlan || spotPrefetchTimerRef.current) return;
    spotPrefetchTimerRef.current = pumpedTimeout(() => {
      spotPrefetchTimerRef.current = null;
      const { region: r, zoom } = spotPrefetchViewRef.current;
      const coming: Spot[] = [];
      for (const [id, z] of spotPhotoPlan.photoAt) {
        const sp = SPOT_BY_ID.get(id);
        if (!sp || spotPhotoZoom(id, z) > zoom + SPOT_PREFETCH_AHEAD || pinPhotoUri(sp)) continue;
        const { latitude, longitude } = sp.coordinates;
        if (Math.abs(latitude - r.latitude) <= r.latitudeDelta && Math.abs(longitude - r.longitude) <= r.longitudeDelta) coming.push(sp);
      }
      coming.sort((a, b) => (spotPhotoPlan.sortOf.get(a.id) ?? 0) - (spotPhotoPlan.sortOf.get(b.id) ?? 0));
      prefetchPinPhotos(coming.slice(0, MAX_SPOT_PREFETCH));
    }, SPOT_PREFETCH_MS);
  }, [region, handoffZoom, spotPhotoPlan]);
  useEffect(() => () => {
    spotReadyTimerRef.current?.();
    spotReadyTickRef.current?.();
    spotPrefetchTimerRef.current?.();
  }, []);
  // Only the selected spot is a MarkerView now.
  const selectedOnly = useMemo(() => (selectedSpot ? [selectedSpot] : []), [selectedSpot]);
  // When the selection moves to another spot, the old spot's native pin is back at once, so its marker goes at once too
  // (a fade-out drew both together for a moment); closing the spot keeps the fade.
  const renderedSpots = useExitingItems(selectedOnly, s => s.id, selectedSpot ? 0 : HANDOFF_FADE_MS);

  // Which side of each spot pin its name goes on — or none. Names default to the LEFT of the pin;
  // when that would run into another pin or an already-placed name the label flips to the right, and
  // when neither side is clear it's dropped altogether (the pin itself always stays) — UNLESS it's
  // the selected spot, whose name is guaranteed to show (left, even overlapping a neighbour's pin
  // if it must) rather than ever disappearing, however far zoomed out or crowded the view gets.
  // Spots claim space in priority order — the selected spot, then ones the user has visited, then
  // the more popular (earlier in the spots data, which is also the order the destination's carousel
  // uses) — so the names that survive a crowd are the ones that matter most. Pixel geometry comes
  // from the true on-screen scale, so this is what the eye actually sees; only relative offsets
  // matter, so the projection needs no camera centre.
  const prevSpotLabelPlanRef = useRef<Map<string, 'left' | 'right' | 'none'>>(new Map());
  const spotLabelHitRef = useRef<{ pxPerDegLng: number; rects: { id: string; rect: { l: number; r: number; t: number; b: number } }[] }>({ pxPerDegLng: 1, rects: [] });
  // The spot pins and their names, one layer per zoom band, drawn below the destination dots. Each layer's min zoom is its
  // band, so Mapbox hides it on the frame a zoom-out passes it, where the JS plan learned the zoom a render or more late:
  //  - spotMini-<band>: every spot's small pin, from its reveal zoom (SPOT_REVEAL_BANDS). Placed after the photo pins and not
  //    allowed to overlap them, so a spot showing its photo pin never also shows its small pin, and one whose photo layer
  //    has just been passed shows its small pin in that frame. Small pins never block anything, each other included
  //    (iconIgnorePlacement). Gated natively, a far spot the plan adds from a viewport it has widened ahead of the zoom
  //    (it used to flash in and out on a fast zoom-out) is not drawn either;
  //  - spotPhoto-<band>: the photo pins, from their band up ('a': never gated), the widest-zoom bands on top;
  //  - spotName-<band>: the names, above every pin (as when they shared the photo layer, which drew every icon before any
  //    name), each band hidden below the later of its name's and its pin's zoom. Always drawn, and they block nothing
  //    (textIgnorePlacement), so a small pin under a neighbour's name stays.
  // During a close or back plan (closeTarget) the bands are off: its fly-to can dip below the target's zooms on the way.
  // Keyed on the band set, so they are added again in this order whenever it changes. A plain array, not a fragment:
  // ShapeSource hands its source id only to its direct children, and a fragment's layers were never made.
  const spotNameStyle = useMemo(() => ({
    textField: ['get', 'label'] as any,
    textFont: ['DIN Pro Bold', 'Arial Unicode MS Bold'],
    textSize: 12,
    textMaxWidth: 10,
    // The side is spotPhotoPlan's (right of the pin, else left), fixed once the name shows; the plan already kept names
    // clear, so they are always drawn. A name on the right is left-aligned, one on the left right-aligned.
    textAnchor: ['case', ['==', ['get', 'side'], 'left'], 'right', 'left'] as any,
    textOffset: ['case', ['==', ['get', 'side'], 'left'], ['literal', [-1.5, 0]], ['literal', [1.5, 0]]] as any,
    textJustify: 'auto',
    textTranslate: [0, -23],
    textOptional: true,
    textAllowOverlap: true,
    textIgnorePlacement: true,
    textPadding: 2,
    textColor: mapType === 'satellite' ? '#FFFFFF' : '#111827',
    textHaloColor: mapType === 'satellite' ? '#000000' : '#FFFFFF',
    textHaloWidth: 1.5,
  }), [mapType]);
  const spotBandLayers = useMemo(() => {
    const text = spotNameStyle;
    // The plan in nativeSpotPins already spaced the photo pins: draw every one (a spot whose photo Mapbox hid would have
    // no pin at all, since its small pin is not drawn), still recording it so names avoid it.
    // Priority comes from the data's order (nativeSpotPins lists the spots by rank), not a symbolSortKey.
    const photoStyle = SPOT_PHOTO_PIN_STYLE;
    // Small pins overlap photo pins (and each other) freely. A spot's own small pin is left out while its photo pin is in the
    // data (img set, see the small pin layers' filter; while its photo fades in, it fades out in spotFadeLayers): the data carries a photo exactly from the zoom it shows. (A step on
    // the camera zoom reading each spot's photo band did not work: Mapbox evaluates a zoom-and-data expression at whole
    // zoom levels, so a small pin stayed up behind its photo pin until the next whole level.)
    const miniStyle = SPOT_MINI_PIN_STYLE;
    const base = ['all', ['!=', ['get', 'img'], ''], ['!=', ['get', 'sel'], 1]];
    const photoKeys = [...spotBands.photo.map(String).reverse(), 'a'];
    const sig = `${spotBands.photo.join()}|${spotBands.name.join()}`;
    const layers: React.ReactElement[] = [];
    for (const k of [...SPOT_REVEAL_BANDS.map(String), 'a']) layers.push(
      <MapboxGL.SymbolLayer key={`${sig}m${k}`} id={`spotMini-${k}`} belowLayerID="destStampCircles"
        filter={['all', ['!=', ['get', 'sel'], 1], ['==', ['get', 'img'], ''], ['==', ['get', 'rb'], k]] as any} minZoomLevel={k === 'a' ? 0 : Number(k)} style={miniStyle as any} />,
    );
    for (const k of photoKeys) layers.push(
      <MapboxGL.SymbolLayer key={`${sig}p${k}`} id={`spotPhoto-${k}`} belowLayerID="destStampCircles"
        filter={[...base, ['==', ['get', 'pb'], k]] as any} minZoomLevel={k === 'a' ? 0 : Number(k)} style={photoStyle as any} />,
    );
    for (const k of [...spotBands.name.map(String), 'a']) layers.push(
      <MapboxGL.SymbolLayer key={`${sig}n${k}`} id={`spotName-${k}`} belowLayerID="destStampCircles"
        filter={[...base, ['!=', ['get', 'label'], ''], ['==', ['get', 'nb'], k]] as any} minZoomLevel={k === 'a' ? 0 : Number(k)} style={text as any} />,
    );
    return layers;
  }, [spotBands, spotNameStyle]);
  // The photo pins and names fading in (see runSpotFade), above the band layers, and their small pins fading out, below them
  // (`under`): above them the fading small pin jumped in front of the small pins it had been behind before its photo showed.
  // Apart from spotBandLayers, whose dozens of layers would each be updated natively by a change of opacity. Keyed on the
  // band set like them: when it changes they are added again just below destStampCircles in render order, so these must be
  // too, or the photos fade in behind the small pins.
  const spotFadeLayers = useMemo(() => {
    const sig = `${spotBands.photo.join()}|${spotBands.name.join()}`;
    const transition = { duration: spotFadeOn ? SPOT_FADE_MS : 0, delay: 0 };
    const under = (
      <MapboxGL.SymbolLayer key={`${sig}m`} id="spotMini-fade" belowLayerID="destStampCircles"
        filter={['all', ['!=', ['get', 'img'], ''], ['!=', ['get', 'sel'], 1], ['==', ['get', 'pb'], 'fade']] as any}
        style={{ ...SPOT_MINI_PIN_STYLE, iconOpacity: spotFadeOn ? 0 : 1, iconOpacityTransition: transition } as any} />
    );
    const over = [
      <MapboxGL.SymbolLayer key={`${sig}p`} id="spotPhoto-fade" belowLayerID="destStampCircles"
        filter={['all', ['!=', ['get', 'img'], ''], ['!=', ['get', 'sel'], 1], ['==', ['get', 'pb'], 'fade']] as any}
        style={{ ...SPOT_PHOTO_PIN_STYLE, iconOpacity: spotFadeOn ? 1 : 0, iconOpacityTransition: transition } as any} />,
      <MapboxGL.SymbolLayer key={`${sig}n`} id="spotName-fade" belowLayerID="destStampCircles"
        filter={['all', ['!=', ['get', 'img'], ''], ['!=', ['get', 'sel'], 1], ['!=', ['get', 'label'], ''], ['==', ['get', 'nb'], 'fade']] as any}
        style={{ ...spotNameStyle, textOpacity: spotFadeOn ? 1 : 0, textOpacityTransition: transition } as any} />,
    ];
    return { under, over };
  }, [spotFadeOn, spotBands, spotNameStyle]);

  const spotLabelPlan = useMemo(() => {
    const plan = new Map<string, 'left' | 'right' | 'none'>();
    // ALL rendered spots (including ones mid-exit-fade) count for collision geometry — a spot
    // that just dropped below the zoom threshold is still on screen for PIN_EXIT_MS fading out,
    // and if a surviving neighbour is allowed to treat its pin as already gone, the neighbour's
    // label snaps to reclaim that side while the old pin is still visibly there, producing an
    // abrupt swap for one or more frames right at the zoom threshold. Only LIVE spots get a
    // label newly planned below; an exiting spot keeps whatever side it last had (via the ref)
    // instead of resetting to the 'left' default, so its own label doesn't also jump right as
    // it starts fading.
    const all = renderedSpots.map(r => r.item);
    if (all.length === 0) { prevSpotLabelPlanRef.current = plan; return plan; }
    const live = renderedSpots.filter(r => !r.exiting).map(r => r.item);
    const exitingIds = renderedSpots.filter(r => r.exiting).map(r => r.item.id);
    // Same scale the pin/dot plan uses (pinPlanLngDelta), so during a close the names are placed for the view the pins
    // are planned for, and don't re-place themselves once the camera settles.
    const pxPerDegLng = SCREEN_W_GLOBAL / pinPlanLngDelta;
    type Rect = { l: number; r: number; t: number; b: number };
    const geo = new Map<string, { pin: Rect; cy: number; cx: number; half: number; w: number; h: number }>();
    for (const sp of all) {
      const m = mercatorPx(sp.coordinates.longitude, sp.coordinates.latitude, pxPerDegLng);
      const x = m.x, y = -m.y;                         // screen y grows downward, mercator's grows north
      const sel = selectedSpot?.id === sp.id;
      const bubble = sel ? SPOT_PIN_SIZE_SELECTED : SPOT_PIN_SIZE;
      const tail = 10;
      geo.set(sp.id, {
        pin: { l: x - bubble / 2, r: x + bubble / 2, t: y - bubble - tail, b: y },
        cx: x, cy: y - (bubble + tail) / 2, half: bubble / 2,   // the row centres the label on bubble + tail
        // The label wraps at SPOT_LABEL_MAX_CHARS per line (see spotLabelLines): as wide as its longest
        // line, as tall as its line count.
        w: Math.max(...spotLabelLines(sp.name).map(l => l.length)) * 6.6 + 4,   // 12px bold: ~6.6px per character
        h: spotLabelLines(sp.name).length * SPOT_LABEL_LINE_H,
      });
    }
    const PAD = 3;
    const hits = (a: Rect, b: Rect) =>
      a.l < b.r + PAD && a.r > b.l - PAD && a.t < b.b + PAD && a.b > b.t - PAD;
    const labelRectFor = (g: { cx: number; cy: number; half: number; w: number; h: number }, side: 'left' | 'right'): Rect => {
      const l = side === 'left' ? g.cx - g.half - SPOT_LABEL_GAP - g.w : g.cx + g.half + SPOT_LABEL_GAP;
      return { l, r: l + g.w, t: g.cy - Math.max(8, g.h / 2), b: g.cy + Math.max(8, g.h / 2) };
    };
    const placedLabels: Rect[] = [];
    // Destination photo pins on screen (and the name under each) are obstacles too: they are native map symbols drawn BENEATH
    // the spot markers, so a spot name left to run across one would sit on top of the destination's icon. The pin circle is
    // centred on its coordinate with its name hanging below (about 90px wide, up to two 13px lines).
    const destBlocks: Rect[] = [];
    for (const id of destPinPlan.photoIds) {
      // A destination whose pin is hidden because the camera is inside it (its spot pins have taken over) is no obstacle:
      // it is still in the photo plan, and its invisible pin used to keep the spot at its centre (Auckland's Sky Tower) small.
      if (hiddenDestIds.has(id)) continue;
      const d = DESTINATIONS.find(dd => dd.id === id);
      if (!d) continue;
      const m = mercatorPx(d.coordinates.longitude, d.coordinates.latitude, pxPerDegLng);
      const x = m.x, y = -m.y, R = PIN_SIZE / 2 + 2;
      const nameW = Math.min(90, d.name.length * 6.3), nameH = d.name.length * 6.3 > 90 ? 26 : 13;
      destBlocks.push({ l: x - Math.max(R, nameW / 2), r: x + Math.max(R, nameW / 2), t: y - R, b: y + R + 4 + nameH });
    }
    // Exiting spots pre-claim their previous label rect so live spots' collision checks below
    // still see it as occupied — the same protection a still-live spot would give a neighbour.
    for (const id of exitingIds) {
      const prevSide = prevSpotLabelPlanRef.current.get(id);
      if (!prevSide) continue;
      plan.set(id, prevSide);
      if (prevSide !== 'none') placedLabels.push(labelRectFor(geo.get(id)!, prevSide));
    }
    const order = [...live].sort((a, b) => {
      const rank = (sp: Spot) =>
        (selectedSpot?.id === sp.id ? -2_000_000 : 0) + (visitIndex.isSpotVisited(sp.id) ? -1_000_000 : 0) + (SPOT_ORDER.get(sp.id) ?? 0);
      return rank(a) - rank(b);
    });
    for (const sp of order) {
      const g = geo.get(sp.id)!;
      const clear = (rect: Rect) => {
        for (const other of all) if (other.id !== sp.id && hits(rect, geo.get(other.id)!.pin)) return false;
        for (const lab of placedLabels) if (hits(rect, lab)) return false;
        for (const blk of destBlocks) if (hits(rect, blk)) return false;
        return true;
      };
      // A name stays on the side it is already on while that side is still clear, and only then tries the other: always
      // trying left first made names flick between sides as small zoom changes cleared and blocked the left one.
      const prevSide = prevSpotLabelPlanRef.current.get(sp.id);
      const sides: ('left' | 'right')[] = prevSide === 'right' ? ['right', 'left'] : ['left', 'right'];
      let placed = false;
      for (const side of sides) {
        const rect = labelRectFor(g, side);
        if (clear(rect)) { plan.set(sp.id, side); placedLabels.push(rect); placed = true; break; }
      }
      if (placed) continue;
      const left = labelRectFor(g, 'left');
      // The selected spot's name never drops to 'none', however crowded the view — it's
      // first in `order` (priority rank), so the only thing that can still block both sides
      // here is another spot's PIN sitting right on top of it (common once zoomed out far
      // enough to show many spots at once). Some overlap with a neighbour's pin reads better
      // than losing the one label the user is actually focused on.
      if (selectedSpot?.id === sp.id) { plan.set(sp.id, 'left'); placedLabels.push(left); continue; }
      plan.set(sp.id, 'none');
    }
    // Where each visible name sits, in the same absolute mercator-pixel space as the geometry above, so
    // a tap on the name can be matched to its spot (see the map's onPress).
    const hitRects: { id: string; rect: Rect }[] = [];
    for (const sp of live) {
      const side = plan.get(sp.id);
      if (!side || side === 'none') continue;
      // The planner's cy sits half a tail below where the label is actually drawn (centred on the
      // bubble), so shift the tap target up to match what's on screen.
      const shift = 10 / 2;
      const r = labelRectFor(geo.get(sp.id)!, side);
      hitRects.push({ id: sp.id, rect: { l: r.l, r: r.r, t: r.t - shift, b: r.b - shift } });
    }
    spotLabelHitRef.current = { pxPerDegLng, rects: hitRects };
    prevSpotLabelPlanRef.current = plan;
    return plan;
  }, [renderedSpots, pinPlanLngDelta, selectedSpot, savedSpots, visitIndex, destPinPlan, hiddenDestIds]);
  // The selected spot's name sits on the side its native pin's name uses (spotPhotoPlan), so selecting a spot or swiping
  // the carousel never flips the name from one side of the pin to the other; the marker-only plan is the fallback.
  const markerLabelSide = (id: string): 'left' | 'right' | 'none' => {
    const planned = spotPhotoPlan?.nameAt.get(id)?.side;
    const fallback = spotLabelPlan.get(id) ?? 'left';
    return planned && fallback !== 'none' ? planned : fallback;
  };

  // Spot pins in depth order: northernmost first, southernmost last. MarkerViews stack by when they
  // were mounted, so mounting in this order puts a pin that is lower on the map in front of any pin
  // above it. A pin is ONE element, foot and photo together: wherever two crowd each other, the one
  // whose foot (its pointed tip) is nearer the top of the screen is behind the other as a whole,
  // never just its tail. The order is by latitude alone (fixed, unlike anything camera-dependent),
  // so pins joining or leaving never reorder the ones already on the map, which would remount them
  // and make them blink.
  const spotsByDepth = useMemo(
    () => [...renderedSpots].sort((a, b) => b.item.coordinates.latitude - a.item.coordinates.latitude),
    [renderedSpots],
  );

  // ── Search results ────────────────────────────────────────────────────────
  const searchResults = useMemo(() => computeSearchResults(searchQuery), [searchQuery]);
  // What shows before anything is typed (see computeSuggestions) — possibly nothing. Worked out when
  // search opens, from the map view at that moment: the camera doesn't move while searching (the white
  // backdrop covers the map), so there's no need to recompute it on every camera frame.
  const searchSuggestions = useMemo(() => !searchFocused ? [] : computeSuggestions({
    recents: recentSearches ?? [],
    view: { ...regionRef.current, zoom: camZoomRef.current },
    visitIndex,
  }), [searchFocused, recentSearches, visitIndex]);
  // Text typed into the search bar never outlives the search: whenever the bar isn't focused,
  // any query is dropped — including one that arrives late (the native field can re-report its
  // old text through onChangeText when it's blurred in the same tick it's emptied, which is
  // how a picked result's query used to linger). Runs on searchQuery too, not just
  // searchFocused, so a stray late change is caught as well.
  useEffect(() => {
    if (!searchFocused && searchQuery) {
      setSearchQuery('');
      searchInputRef.current?.clear();
    }
  }, [searchFocused, searchQuery]);

  // TEMPORARY diagnostic for a bug where the destination sheet vanishes (instantly, not a slide)
  // while zooming out, leaving the back pill: logs every change of the state that decides which
  // sheet is mounted, so the console shows which one flips at that moment.
  useEffect(() => {
    if (!__DEV__) return;
    console.log('[sheet-trace]', JSON.stringify({
      mapState, dest: selectedDest?.id ?? null, spot: selectedSpot?.id ?? null,
      country: selectedCountry?.countryCode ?? null, searchFocused,
    }));
  }, [mapState, selectedDest, selectedSpot, selectedCountry, searchFocused]);

  // Detect when selected country/destination has drifted out of the visible viewport




  // ── Fetch the single base style once on mount ─────────────────────────────
  useEffect(() => {
    // Capped so a hung request can't leave the map unmounted: after 4s it mounts on the default style.
    const cap = setTimeout(() => setStyleResolved(true), 4000);
    fetchStyleNoLabels('mapbox/standard')
      .then(json => { if (json) setBaseStyle(json); })
      .catch(() => {})
      .finally(() => { clearTimeout(cap); setStyleResolved(true); });
    return () => clearTimeout(cap);
  }, []);

  // ── Breadcrumb helpers ────────────────────────────────────────────────────
  // Two separate springs, not Animated.parallel: when a second call interrupted the first, the interrupted parallel stopped
  // its members by stopping their VALUES (a spring's stop() is value.stopAnimation()), which halted the new springs too,
  // and the search bar was left resting half-transparent after a sheet's X.
  const showBreadcrumb = useCallback((show: boolean) => {
    // A new selection (one made while an X close was still under way, say) brings the breadcrumb back as it now is.
    if (show && !frozenCrumbFadeRef.current) { crumbFrozenRef.current = false; setFrozenCrumb(null); }
    Animated.spring(worldPillAnim, { toValue: show ? 0 : 1, damping: 22, stiffness: 280, useNativeDriver: true }).start();
    Animated.spring(breadcrumbAnim, { toValue: show ? 1 : 0, damping: 22, stiffness: 280, useNativeDriver: true }).start();
  }, [worldPillAnim, breadcrumbAnim]);

  // ── Camera helpers ────────────────────────────────────────────────────────
  // `mode` defaults to 'easeTo' (center + zoom interpolate linearly together — the right
  // choice for most moves here, including the country-fit transitions above). A big
  // pan-distance-AND-zoom-in-depth move (selecting a destination from a wide country view)
  // reads badly under pure linear interpolation though: early in the animation the pan is a
  // tiny fraction of the (still zoomed-out) screen, so it's imperceptible, while the zoom
  // itself is very visible — then as zoom deepens near the end, that same linear-in-degrees
  // pan suddenly covers a huge number of screen pixels, reading as "zooms into the country's
  // middle, THEN rapidly pans to the destination" even though the interpolation itself was
  // smooth throughout. 'flyTo' (Mapbox's van Wijk/Nuij curve, purpose-built for exactly this
  // combination) keeps the destination visually converging throughout instead, so callers
  // doing a big zoom-in-toward-a-point pass 'flyTo' explicitly.
  // Drops the pending capture of a country fit's final camera (see countryCacheArmRef). Called from the
  // shared camera entry points, so ANY subsequent camera move — selecting a destination, backing out to
  // the world, a search jump — stops the idle that follows it from being recorded as that country's default
  // camera.
  const cancelCountryCapture = useCallback(() => {
    countryCacheArmRef.current = null;
  }, []);
  useEffect(() => () => {
    if (suppressFrameSyncTimerRef.current) clearTimeout(suppressFrameSyncTimerRef.current);
    if (programmaticCameraMoveTimerRef.current) clearTimeout(programmaticCameraMoveTimerRef.current);
  }, []);

  // Marks the camera as moving under our own control for `durationMs` (the animation's own
  // duration — the source of truth) plus a small buffer for the final camera-changed events to
  // land. Any previous move's timer is replaced, so a camera command issued mid-animation
  // extends the window to cover the NEW animation rather than letting the old timer clear it
  // early, and nothing can be left stuck on. A user gesture also clears it (see
  // handleCameraChanged), so taking over the map mid-animation restores the south-limit
  // glide-back immediately.
  // A pin tap that opens a sheet starts the camera's flight only once the sheet has slid in (SHEET_SLIDE_IN_MS): the map
  // flying and the sheet sliding in the same frames made the slide stutter (the slide was smooth with the camera move
  // switched off, and closing, which moves the camera after the sheet is gone, was always smooth). handleMarkerPress and
  // handleSpotPress set the hold; the camera helpers below wait it out.
  const cameraHoldUntilRef = useRef(0);
  // "← Country": the camera waits until the map has taken the country's destination pins (planned for the country view at
  // the tap) before zooming out. The pin data changes at the tap, but Mapbox applies a new GeoJSON in the background, and
  // with the camera already moving it went on drawing the old pins for about half a second: destinations that are not
  // photo pins in the country view (Lake Tekapo, Oamaru) showed as the zoom-out passed them, then vanished. The map's next
  // idle comes once the new data is drawn; the timer is a safety net.
  const cameraAfterPinsRef = useRef<{ move: () => void; since: number; timer: ReturnType<typeof setTimeout> } | null>(null);
  const fireCameraAfterPins = useCallback(() => {
    const job = cameraAfterPinsRef.current;
    if (!job) return;
    cameraAfterPinsRef.current = null;
    clearTimeout(job.timer);
    job.move();
  }, []);
  const runCameraAfterPins = useCallback((move: () => void) => {
    if (cameraAfterPinsRef.current) clearTimeout(cameraAfterPinsRef.current.timer);
    cameraAfterPinsRef.current = { move, since: Date.now(), timer: setTimeout(fireCameraAfterPins, CAMERA_AFTER_PINS_MAX_MS) };
  }, [fireCameraAfterPins]);
  // Runs once, right after the next commit (see handleCloseToMap: an X close from full-screen waits for its pin plan).
  const afterCommitRef = useRef<(() => void) | null>(null);
  // A back tap ("← Country", "← Destination") swaps sheets in one heavy commit; its camera move waits for that commit and
  // starts on the next frame (cameraAfterCommitRef, run by the effect below), so the zoom-out neither starts under the
  // swap's main-thread work nor waits a fixed time that is too short on a slow render and wasted on a quick one.
  const cameraAfterCommitRef = useRef(false);
  const pendingCameraMoveRef = useRef<(() => void) | null>(null);
  const afterSheetSlideIn = useCallback((move: () => void) => {
    if (cameraAfterCommitRef.current) {
      cameraAfterCommitRef.current = false;
      pendingCameraMoveRef.current = move;   // a newer back tap's move replaces an older one that has not started
      return;
    }
    const wait = cameraHoldUntilRef.current - Date.now();
    cameraHoldUntilRef.current = 0;
    if (wait > 0) setTimeout(move, wait); else move();
  }, []);
  useEffect(() => {
    // The tap that set cameraAfterCommitRef registers its move in the same handler, before this commit; a flag still set
    // here had no move (the camera stays put) and must not hold back a later, unrelated one.
    cameraAfterCommitRef.current = false;
    const move = pendingCameraMoveRef.current;
    if (!move) return;
    pendingCameraMoveRef.current = null;
    requestAnimationFrame(move);
  });
  useEffect(() => {
    const run = afterCommitRef.current;
    if (!run) return;
    afterCommitRef.current = null;
    run();
  });
  const beginProgrammaticCameraMove = useCallback((durationMs: number) => {
    programmaticCameraMoveRef.current = true;
    if (programmaticCameraMoveTimerRef.current) clearTimeout(programmaticCameraMoveTimerRef.current);
    programmaticCameraMoveTimerRef.current = setTimeout(() => {
      programmaticCameraMoveRef.current = false;
      programmaticCameraMoveTimerRef.current = null;
    }, durationMs + PROGRAMMATIC_CAMERA_BUFFER_MS);
  }, []);

  const animateCamera = useCallback((reg: Region, duration = 500, mode: 'easeTo' | 'flyTo' = 'easeTo') => {
    cancelCountryCapture();
    afterSheetSlideIn(() => {
      beginProgrammaticCameraMove(duration);
      setCameraShortest({
        centerCoordinate: [reg.longitude, reg.latitude],
        zoomLevel: latDeltaToZoom(reg.latitudeDelta),
        animationDuration: duration,
        animationMode: mode,
      });
    });
  }, [cancelCountryCapture, beginProgrammaticCameraMove, afterSheetSlideIn]);

  // Computes an explicit centerCoordinate + zoomLevel ourselves (the exact same primitives
  // animateCamera uses) rather than handing raw coordinates to setCamera's `bounds` field —
  // 'flyTo' fixed the zoom-IN destination-select transition (see animateCamera's own
  // comment) but did NOT fix the equivalent zoom-OUT case (destination→country) as long as
  // it went through `bounds`: bounds-fitting appears to run its own internal path-finding
  // regardless of the requested animationMode, so 'flyTo' silently had no effect there and
  // it kept reading as "pan to centre, then zoom" instead of one continuous swoop. Computing
  // center/zoom in JS and passing them as plain centerCoordinate/zoomLevel — the same fields
  // animateCamera already proved 'flyTo' works correctly with — sidesteps that entirely.
  //
  // The math: latDeltaToZoom expects a full-SCREEN-HEIGHT-equivalent degree span (that's
  // what a Region's own latitudeDelta means everywhere else in this file); panInvariantLatDelta
  // converts a longitude span into that same height-equivalent unit (see its own comment).
  // So: inflate the raw lng/lat span by how much of the screen the padding eats on each
  // axis, convert both to the height-equivalent unit, and the LARGER of the two (whichever
  // axis is the binding constraint) determines the zoom. The camera's centerCoordinate then
  // has to be offset from the raw bounds' own center by half the padding imbalance (e.g. a
  // much taller bottom padding than top, for the sheet below, means the framed content
  // should sit higher on screen — achieved by placing the camera center SOUTH of the raw
  // center, not AT it), converted from px to degrees using the resolved zoom's scale.
  const fitCoords = useCallback((
    coords: { latitude: number; longitude: number }[],
    padding: { top: number; right: number; bottom: number; left: number },
    duration = 500,
    mode: 'easeTo' | 'flyTo' = 'easeTo',
  ) => {
    if (!coords.length) return;
    cancelCountryCapture();
    const lngs = coords.map(c => c.longitude);
    const lats = coords.map(c => c.latitude);
    const ne = { longitude: Math.max(...lngs), latitude: Math.max(...lats) };
    const sw = { longitude: Math.min(...lngs), latitude: Math.min(...lats) };
    const lngSpan = Math.max(ne.longitude - sw.longitude, 0.0001);
    const latSpan = Math.max(ne.latitude  - sw.latitude,  0.0001);

    const availW = Math.max(40, SCREEN_W_GLOBAL - padding.left - padding.right);
    const availH = Math.max(40, H - padding.top - padding.bottom);

    const effLngSpan = lngSpan * (SCREEN_W_GLOBAL / availW);
    const effLatSpan = latSpan * (H / availH);
    const bindingLatDelta = Math.max(panInvariantLatDelta(effLngSpan), effLatSpan);
    const zoomLevel = latDeltaToZoom(bindingLatDelta);

    // Actual (unpadded) full-height-equivalent latDelta at the resolved zoom — inverts
    // latDeltaToZoom — used to get the px-per-degree scale for the center offset below.
    const settledLatDelta = 360 / Math.pow(2, zoomLevel + 1);
    const scale = H / settledLatDelta; // px per degree, both axes (pan-invariant approximation)

    const dxPx = (padding.left - padding.right) / 2;
    const dyPx = (padding.top - padding.bottom) / 2;
    const rawCenterLng = (ne.longitude + sw.longitude) / 2;
    const rawCenterLat = (ne.latitude  + sw.latitude)  / 2;

    beginProgrammaticCameraMove(duration);
    setCameraShortest({
      centerCoordinate: [rawCenterLng - dxPx / scale, rawCenterLat + dyPx / scale],
      zoomLevel,
      animationDuration: duration,
      animationMode: mode,
    });
  }, [cancelCountryCapture, beginProgrammaticCameraMove]);

  // Default framing for a freshly-selected country. The vertical window runs from the very
  // top of the screen down to wherever the sheet's top edge will settle, and the country is
  // centred in it; horizontal bounds are the full screen width, edge to edge. Whichever axis
  // the bounding box touches first (wide countries hit left/right, tall ones hit top/bottom)
  // is backed off by 10% so the borders never sit flush.
  //
  // `framing` picks the bottom of that window, which has to match the snap state the sheet
  // will actually open in — frame for a full screen against a half-screen sheet and the
  // country's lower half ends up hidden behind it:
  //   • 'topHalf' — sheet opens at half-screen (the usual case). Window is y 0..H/2, H/2
  //     being CountrySheet's own COLLAPSED_Y.
  //   • 'full'    — sheet opens in bottom-screen/peek (returning up from a destination via
  //     the breadcrumb). Window runs to the top of the peek strip, i.e. everything the user
  //     can actually see.
  //
  // The top bound is a plain 0 — no room is reserved for the breadcrumb pill, since that pill
  // fades out whenever it would overlap (see crumbGateStyle). An earlier version reserved the
  // pill's height at the top; that's deliberately gone.
  //
  // ONE camera animation, computed natively by patches/@rnmapbox+maps+10.3.1.patch (`fitWindow`).
  //
  // This used to be two moves — Mapbox's bounds fit, then a corrective moveBy — and each of the two halves of
  // the job is wrong under projection="globe" on its own:
  //   • The stock bounds fit (camera(for:padding:)) is documented as unsupported on Globe. Measured on a
  //     simulator: it ignores the sheet padding at globe zooms (Sweden, Norway, France, Japan all landed
  //     ~175px low, i.e. centred on the whole map), respects it only once the map has flattened into
  //     ordinary Mercator (Switzerland), and returns a wrong camera for very large extents (Chile).
  //   • The corrective moveBy is a synthetic drag, which isn't exact on a globe: it left Sweden 41px and
  //     Norway 56px off, and — because it assumed the fit had ignored the padding — overshot Switzerland by
  //     161px, cutting its top off.
  // Two sequential animations also read as two motions however short the second is (see git history).
  //
  // The native mode instead uses Mapbox's own renderer as the oracle: it applies trial cameras instantly (no
  // frame is drawn between them), projects the country's outline with Mapbox's own point(for:), and corrects
  // zoom and centre from where the points actually land, then restores the original camera and returns the
  // final one. No latitude/projection maths of ours is involved. We then animate to it once.
  //
  // Verified on the simulator across Switzerland, Sweden, Norway, France, Japan, the US, Australia,
  // Indonesia and Chile: outline centred in the window to within 0.4px (equal space above and below, equal
  // left and right), 90% fill on the binding axis, nothing off-screen, and a single ~515ms motion with no
  // pause or second movement — for both easeTo and flyTo. Needs a native rebuild (`expo run:ios`) since the
  // patch changes native code.
  const fitCountryDefaultView = useCallback((
    cluster: CountryCluster,
    mode: 'easeTo' | 'flyTo' = 'easeTo',
    framing: 'topHalf' | 'full' = 'topHalf',
    durationMs = 500,
  ) => {
    cancelCountryCapture();
    // Held while a back tap's sheet swap and pin plan land first (cameraHoldUntilRef; see afterSheetSlideIn), as for the
    // destination fits.
    afterSheetSlideIn(() => {
      const bounds = getCountryBounds(cluster.countryCode);
      if (!bounds) {
        const dests = DESTINATIONS.filter(d => d.country === cluster.country);
        if (dests.length > 0) {
          fitCoords(dests.map(d => d.coordinates), { top: 120, right: 120, bottom: 300, left: 120 }, 500, mode);
        }
        return;
      }

      const SHRINK = 0.9;                     // final size = 90% of the "borders touch" fit
      const FIT_MS = durationMs;

      // The MapView is absoluteFill inside MapScreen's root, whose top edge IS the screen's top
      // edge — so screen-y and map-y coincide and the bounds below need no rebasing. Its HEIGHT
      // is shorter than the device's, though: App.tsx's bottom Tab.Navigator reserves layout
      // space below it (the tab bar isn't absolutely positioned), the same fact the sheets' own
      // pillOffsetSV reactions account for. Measured via onLayout, falling back to the same
      // BOTTOM_TAB_H constant those sheets use.
      const mapViewH = mapViewHRef.current || (H - BOTTOM_TAB_H);

      // Already resolved this country at this geometry — go straight to the known camera, skipping the
      // recompute. A plain centre+zoom stop, so 'flyTo' works here just as it does for the fit below.
      // Keyed by framing too — the same country resolves to a different camera in each window.
      const cacheKey = `${cluster.countryCode}:${framing}`;
      const cached = countryCamCacheRef.current[cacheKey];
      if (cached && cached.mapH === mapViewH) {
        beginProgrammaticCameraMove(FIT_MS);
        setCameraShortest({
          centerCoordinate: [cached.lng, cached.lat],
          zoomLevel: cached.zoom,
          animationDuration: FIT_MS,
          animationMode: mode,
        });
        return;
      }

      const topBound = insets.top + 8;        // below the status bar: a tall country's top went under it (New Zealand's)
      const bottomBound = framing === 'full'
        ? Math.max(40, mapViewH - PEEK_STRIP_H) // top of the peek strip — all the visible map
        : H / 2;                                // matches CountrySheet's own COLLAPSED_Y

      // Padding describing the same window. The fitWindow mode ignores it, but a build that predates the native
      // patch (it needs `expo run:ios`) falls back to the stock fit, which does size correctly from it — so an
      // app running new JS on old native lands the right size rather than an arbitrary one.
      const availH = Math.max(40, bottomBound - topBound);
      const insetV = availH * (1 - SHRINK) / 2;
      const insetH = SCREEN_W_GLOBAL * (1 - SHRINK) / 2;

      beginProgrammaticCameraMove(FIT_MS);
      setCameraShortest({
        bounds: {
          ne: [bounds.ne.longitude, bounds.ne.latitude],
          sw: [bounds.sw.longitude, bounds.sw.latitude],
          paddingTop:    topBound + insetV,
          paddingBottom: Math.max(0, mapViewH - bottomBound) + insetV,
          paddingLeft:   insetH,
          paddingRight:  insetH,
          // Fields added by the @rnmapbox/maps patch (not in its types): frame the bounds inside this screen
          // window at `shrink` of its size. See the block comment above.
          mode: 'fitWindow',
          points: getCountryOutline(cluster.countryCode) ?? undefined,
          windowTop: topBound,
          windowBottom: bottomBound,
          shrink: SHRINK,
        } as any,
        animationDuration: FIT_MS,
        animationMode: mode,
      });

      // Arm the capture of the camera this lands on, so later visits (and the country close's half-zoom) can
      // use it. The map idle that follows this single move holds the final camera; handleMapIdle accepts it
      // once FIT_MS has elapsed.
      countryCacheArmRef.current = { code: cluster.countryCode, key: cacheKey, at: Date.now() + FIT_MS };
    });
  }, [fitCoords, cancelCountryCapture, beginProgrammaticCameraMove, afterSheetSlideIn, insets.top]);

  // The zoom fitCountryDefaultView's half-screen ('topHalf') framing lands on: the camera it captured last time, or else an
  // estimate from the country's bounds (the same 90% fit, in mercator). Only a look-ahead target for the pin planning while
  // the camera flies there (see spotCloseTargetRef), so an estimate is enough: a target the camera never quite reaches is
  // cleared by the map idle when it lands.
  const countryTargetZoom = useCallback((cluster: CountryCluster): number | null => {
    const mapViewH = mapViewHRef.current || (H - BOTTOM_TAB_H);
    const cached = countryCamCacheRef.current[`${cluster.countryCode}:topHalf`];
    if (cached && cached.mapH === mapViewH) return cached.zoom;
    const b = getCountryBounds(cluster.countryCode);
    if (!b) return null;
    const lngSpan = Math.max(1e-6, b.ne.longitude - b.sw.longitude);
    const mercY = (lat: number) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
    const latSpan = Math.max(1e-6, mercY(b.ne.latitude) - mercY(b.sw.latitude));
    const zLng = Math.log2((SCREEN_W_GLOBAL * 0.9 * 360) / (512 * lngSpan));
    const zLat = Math.log2(((H / 2) * 0.9 * 2 * Math.PI) / (512 * latSpan));
    return Math.min(zLng, zLat);
  }, []);

  // Destination equivalent of fitCountryDefaultView, and much simpler for two reasons: a
  // destination is a POINT rather than a bounding box, so there's nothing to size — the zoom
  // is just getDestZoomDelta's — and its zoom is deep enough to be squarely in mercator, so the
  // vertical placement solves in closed form (see mercY). No bounds fit, no settle, no cache:
  // one camera stop that lands exactly right the first time.
  //
  // `framing` picks the window the destination is centred in, and must track the snap state
  // the sheet is in, exactly as for countries:
  //   • 'topHalf' — sheet at half-screen. Window y 0..H/2.
  //   • 'full'    — sheet in bottom-screen/peek. Window runs to the top of the peek strip.
  // The camera fitDestinationDefaultView sends the map to — see its comment for the framing math.
  const destDefaultCamera = useCallback((
    // A destination, or anything shaped like one for framing (a standalone spot's area: see standaloneSpotArea).
    dest: Pick<Destination, 'coordinates' | 'defaultZoomSpanKm'>,
    framing: 'topHalf' | 'full',
    zoomFactor = 1,
  ) => {
    const zoom = latDeltaToZoom(getDestZoomDelta(dest)) * zoomFactor;
    const worldSize = 512 * Math.pow(2, zoom);
    const mapViewH = mapViewHRef.current || (H - BOTTOM_TAB_H);
    const bottomBound = framing === 'full'
      ? Math.max(40, mapViewH - PEEK_STRIP_H)
      : H / 2;
    const targetY = bottomBound / 2;   // top bound is 0, so the centre is just half of it
    // Offset the CAMERA centre so the DESTINATION lands at targetY: the camera centre renders
    // at the map view's own middle, so placing the destination higher means centring south of
    // it. Negative (targetY - mapViewH/2) therefore pushes mercY down-screen, i.e. southward.
    const lat = invMercY(
      mercY(dest.coordinates.latitude) - (targetY - mapViewH / 2) / worldSize,
    );
    return { lng: dest.coordinates.longitude, lat, zoom };
  }, []);

  const fitDestinationDefaultView = useCallback((
    dest: Destination,
    // 'none': a jump, for a move hidden behind a full-screen sheet.
    mode: 'easeTo' | 'flyTo' | 'none' = 'easeTo',
    framing: 'topHalf' | 'full' = 'topHalf',
    durationMs = 500,
    // Multiplies the zoom LEVEL (not the visible span): 0.5 lands on half the destination's own
    // default zoom, the same "half the zoom level" step-back the country close uses.
    zoomFactor = 1,
  ) => {
    cancelCountryCapture();
    const cam = destDefaultCamera(dest, framing, zoomFactor);
    afterSheetSlideIn(() => {
      beginProgrammaticCameraMove(durationMs);
      setCameraShortest({
        centerCoordinate: [cam.lng, cam.lat],
        zoomLevel: cam.zoom,
        animationDuration: durationMs,
        animationMode: mode,
      });
    });
  }, [cancelCountryCapture, beginProgrammaticCameraMove, destDefaultCamera, afterSheetSlideIn]);

  // The selected destination's "home" for its breadcrumb return arrow (destHomeRegion +
  // destHomeZoomRef), set to the exact default view `framing` puts the camera on — computed, not
  // observed. Home used to be dropped whenever the camera was sent to the default view and then
  // captured from the next map idle, which made it depend on the user leaving the camera alone
  // until it settled: a quick pan/zoom before that recorded wherever THEIR gesture ended as home
  // (or, zoomed far out, nothing at all), and the arrow then never showed however far they went.
  // The deltas are what the settled camera's bounds report at that zoom: destination zooms are
  // deep in mercator, so the span follows exactly from the zoom, the map view's size and the
  // centre latitude (including mercator's latitude dependence, which an earlier synthesized
  // guess ignored).
  const setDestHomeToDefault = useCallback((dest: Destination, framing: 'topHalf' | 'full', deferReact = false) => {
    const cam = destDefaultCamera(dest, framing);
    const worldSize = 512 * Math.pow(2, cam.zoom);
    const halfH = (mapViewHRef.current || (H - BOTTOM_TAB_H)) / 2 / worldSize;
    const home: Region = {
      latitude: cam.lat,
      longitude: cam.lng,
      latitudeDelta: invMercY(mercY(cam.lat) - halfH) - invMercY(mercY(cam.lat) + halfH),
      longitudeDelta: SCREEN_W_GLOBAL * 360 / worldSize,
    };
    destHomeRegionRef.current = home;
    destHomeZoomRef.current = cam.zoom;
    if (!deferReact) setDestHomeRegion(home);   // deferred: the caller syncs the state from the ref
  }, [destDefaultCamera]);

  // Spot equivalent of fitDestinationDefaultView — same closed-form point-centring math, but
  // fixed at spot zoom (latitudeDelta 0.02) and always framed for the half-screen carousel
  // window (topHalf) rather than a caller-supplied framing. Plain animateCamera centred a
  // spot's coordinate at the MAP VIEW's own middle, which sits well below the carousel
  // sheet's top edge (COLLAPSED_Y = H/2) — so the pin landed hidden behind the sheet instead
  // of in the visible top half, reading as the pin having disappeared.
  const fitSpotView = useCallback((spot: Spot, mode: 'easeTo' | 'flyTo' = 'easeTo', durationMs = 500) => {
    cancelCountryCapture();
    const zoomLevel = latDeltaToZoom(0.02);
    const worldSize = 512 * Math.pow(2, zoomLevel);
    const mapViewH = mapViewHRef.current || (H - BOTTOM_TAB_H);
    const targetY = (H / 2) / 2; // topHalf window: top bound 0, bottom bound H/2
    const centerLat = invMercY(
      mercY(spot.coordinates.latitude) - (targetY - mapViewH / 2) / worldSize,
    );
    afterSheetSlideIn(() => {
      beginProgrammaticCameraMove(durationMs);
      // The camera's position reaches React once, as it lands, not every frame of the zoom (see regionHoldUntilRef): each
      // update re-rendered the map's layers (20-70 ms), and the zoom runs alongside the spot sheet's slide, which stuttered.
      regionHoldUntilRef.current = Date.now() + durationMs + 50;
      setCameraShortest({
        centerCoordinate: [spot.coordinates.longitude, centerLat],
        zoomLevel,
        animationDuration: durationMs,
        animationMode: mode,
      });
    });
  }, [cancelCountryCapture, beginProgrammaticCameraMove, afterSheetSlideIn]);

  // ── Close (X) zoom rule ─────────────────────────────────────────────────────
  // A bare-X close (a laterally-entered spot/destination, or a country) animates the camera to
  // a target view (see each handler for what that is). If the user is already zoomed out further
  // than that target's zoom, the close leaves the camera exactly where it is instead — they chose
  // that wider view, and zooming back IN as part of closing something reads backwards. So each
  // such handler resolves its target zoom first and checks it here before moving. NOT applied to
  // the "‹ Parent" back buttons (a destination drilled into from its country, a spot from its
  // destination): those navigate UP a level and always land on the parent's default view,
  // however far out the user has zoomed.
  //
  // A close that stays put must also let go of the held selection itself (releaseHeldSelection):
  // the pin/pill planning normally keeps the closed selection until the close's zoom-out settles,
  // but with no camera move there's no idle to release it, so the closed destination's pin (or
  // country's pill) would stay forced on, and styled as selected, until the user next touched the
  // map. Released right away, the planning re-plans at the current zoom at once: the pin shows
  // deselected, or fades out through its normal exit fade if it doesn't belong at this zoom.
  const isZoomedOutBeyond = useCallback((targetZoom: number) =>
    camZoomRef.current < targetZoom - ZOOM_EPSILON, []);

  // ── Handlers ─────────────────────────────────────────────────────────────
  // Drops the selected country when the destination being opened belongs to a DIFFERENT one. The
  // selection is kept on purpose while drilling into a destination of the same country (so the
  // country pill doesn't flash back before the zoom lands), but carried over to another country's
  // destination it left that country's border highlight, glow and pin ranking switched on around
  // a place that isn't in it — e.g. Austria still outlined while Venice's sheet was open.
  const dropCountryIfForeign = useCallback((destCountry: string) => {
    const sel = selectedCountryRef.current;
    if (!sel || sel.country === destCountry) return;
    selectedCountryRef.current = null;
    setSelectedCountry(null);
    countryHomeRegionRef.current = null;
    setCountryHomeRegion(null);
  }, []);

  const handleMarkerPress = useCallback((dest: Destination) => {
    const tapFrom = { country: selectedCountryRef.current, dest: selectedDestRef.current };   // see beginDestTapPlan
    cameraHoldUntilRef.current = Date.now() + SHEET_SLIDE_IN_MS;
    // Provenance: a normal drill-down only when the tapped destination actually belongs to
    // the currently selected country — not just "is *some* country selected". Rank-1
    // "anchor" destinations from OTHER countries are deliberately shown (as stamps) even
    // while a country is selected, so every country pill can keep forming on the world map;
    // tapping one of those isn't a drill-down into the selected country at all. Otherwise
    // the back pill would falsely claim "‹ Country A" for a destination that's actually in
    // Country B. Anything that doesn't match — including no country selected — is treated
    // as a free-zoom tap: the X pill zooms out to the country's default view instead of
    // reopening a country sheet the user never visited. handleSearchSelect overrides to
    // 'search' right after calling this. (Ref, not the selectedCountry closure — handleSearchSelect
    // sets the ref synchronously before calling here.)
    if (selectedCountryRef.current?.country === dest.country) {
      setDestOrigin('country');
    } else {
      setDestOrigin('map');
    }
    // Keep selectedCountry set — we're drilling into a destination within the country.
    // Clearing it would briefly re-show the country pill before the zoom animation lands.
    // CountrySheet is suppressed by the !selectedDest guard on its render condition.
    lastCountryPressRef.current = Date.now(); // prevent auto-dismiss during destination zoom
    if (zoomTimerRef.current) { clearTimeout(zoomTimerRef.current); zoomTimerRef.current = null; }
    holdRegionForSlide(SLIDE_HOLD_MS);
    prevRegionRef.current = regionRef.current;
    prevCountryRef.current = selectedCountry;
    dropCountryIfForeign(dest.country);
    selectedDestRef.current = dest;
    setSelectedDest(dest);
    const tapCam = destDefaultCamera(dest, 'topHalf');
    const tapSpots = spotsInTapView(dest.id, tapCam, tapCam.zoom);
    beginDestTapPlan(dest.id, tapCam.zoom, tapFrom, tapSpots, !destPhotoShownRef.current(dest.id));
    // Kick off DestinationSheet's own hero-photo fetch right now, in parallel with the sheet's
    // slide-up/camera animation, instead of waiting for it to mount a render cycle later.
    prefetchWikiThumbnail(dest.id, photoCache, dest.name, HEADER_PX);
    // Likewise the pin photos of the spots its view will show (its own first), so they are on disk by the time the camera lands.
    prefetchPinPhotos(tapSpots);
    setMapState('context');
    setZoomedIntoDestination(true);
    showBreadcrumb(true);
    // Opening a destination clears any spot drilldown.
    selectedSpotRef.current = null;
    setSelectedSpot(null);
    setSpotFocusId(null);
    // Set synchronously (not left to DestinationSheet's own mount effect to report back) —
    // that report is a passive useEffect, which can flush AFTER a native camera-changed
    // event already landed and read this ref for its own peek-on-pan gate. If the user
    // pans right after tapping (very plausible), that gate could see a STALE value left
    // over from whatever was open before (even 'peek', if the previous sheet was peeking)
    // and skip bumping peekSignal entirely — the new sheet then never dropped to peek on
    // that first pan, reading as "jumps back to collapsed instead of going to peek."
    // DestinationSheet always opens 'collapsed' by default (initialSnap only ever requests
    // otherwise from a caller that doesn't run through this path). isFingerDraggingMap, not
    // isMapInteracting — see its own comment: a tap landing while a previous pan is still
    // coasting on momentum must still open collapsed, not get stuck peeking.
    const openPeeked = isFingerDraggingMap();
    setSheetSnapState(openPeeked ? 'peek' : 'collapsed');
    // The new destination opens at half-screen, where there is no breadcrumb. The gate's inputs normally ease over the
    // sheet's slide, which left a breadcrumb that was already showing (the map had been panned, or a country prompt was
    // up) visible for that fade — a flash — so they snap to their half-screen values here instead.
    // Unless it was showing (the old sheet at bottom-screen): then it fades out as it was (fadeCrumbForNewSelection).
    const crumbShowing = sheetCollapsedSV.value < 0.5 && Math.max(returnPromptProgress.value, destReturnPromptProgress.value, crumbPeekSV.value) > 0.05;
    if (!openPeeked && crumbShowing) fadeCrumbForNewSelection();
    else if (!openPeeked) {
      crumbPeekSV.value = 0;
      sheetCollapsedSV.value = 1;
      returnPromptProgress.value = 0; returnPromptVisibleRef.current = false;
    }
    // destHomeRegion is set right away to the exact default view the fly-to below targets (see
    // setDestHomeToDefault) — not captured from wherever the camera first comes to rest, which a
    // quick pan/zoom before the flight settled used to turn into the wrong home (no arrow).
    setDestHomeToDefault(dest, 'topHalf');
    if (!frozenCrumbFadeRef.current) { destReturnPromptProgress.value = 0; destReturnPromptVisibleRef.current = false; }
    // Suppresses prompt evaluation while the flight is still on its way to home (the camera is
    // legitimately "away" until it lands). A user gesture ends this early — see
    // handleCameraChanged — since from then on the camera is theirs.
    destFlightInterruptedRef.current = false;
    suppressDestReturnPromptRef.current = true;
    if (suppressDestReturnPromptTimerRef.current) clearTimeout(suppressDestReturnPromptTimerRef.current);
    suppressDestReturnPromptTimerRef.current = setTimeout(() => { suppressDestReturnPromptRef.current = false; }, 650);
    // 'flyTo' — see animateCamera's own comment. Selecting a destination is exactly the
    // big-pan-plus-deep-zoom-in case pure easeTo reads badly for. 'topHalf' because the sheet
    // opens at half-screen here (see the synchronous snap reset above).
    fitDestinationDefaultView(dest, 'flyTo', 'topHalf');
    // Reads region via regionRef (not a dep) so this callback stays stable across pans and
    // doesn't bust the memoized destination-pin marker list.
  }, [selectedCountry, showBreadcrumb, animateCamera, dropCountryIfForeign, setDestHomeToDefault, beginDestTapPlan, destDefaultCamera, fadeCrumbForNewSelection]);

  const handleSheetExpand = useCallback(() => setMapState('sheet'), []);
  const handleCloseSheet = useCallback(() => {
    setMapState('context');
  }, []);


  // Shared by CountrySheet, DestinationSheet, SpotSheet AND ExploreSheet (see its own
  // onSnapStateChange, remapped to this shared vocabulary) — only one sheet is ever mounted
  // at a time, so a single ref tracks "is whichever sheet is currently open peeking."
  //
  // When the sheet's snap changes between peek (bottom-screen) and collapsed (half-screen),
  // the map SHIFTS by exactly as many screen pixels as the visible-window's centre moved —
  // it does NOT re-frame to any destination/country's default view. That distinction is the
  // whole point: a re-frame has a target (computed from the selection, or "world" if there
  // is none for Explore) and can relocate the map to somewhere the user didn't ask to go — a
  // shift has no target at all, it just keeps whatever the user was already looking at
  // centred in the new window. It literally cannot send the user home, because it never
  // computes where "home" is. That also means it's blind to what's selected, so it applies
  // uniformly to all four sheets and needs no `selectedX ? ... : ...` branching.
  //
  // "Window centre" here is the vertical midpoint of the map that's actually visible below
  // the sheet: y 0 to H/2 at half-screen (matching every sheet's own COLLAPSED_Y), y 0 to
  // (mapViewH − PEEK_STRIP_H) at bottom-screen. moveBy takes raw screen pixels (it's a
  // synthetic drag internally), which is exactly the right primitive for a pixel delta that
  // has no geographic meaning of its own.
  // The refs, shared values and camera move here take effect at once; the React state (setSheetPeeking and the home
  // regions) follows once the sheet has settled, since the re-render it costs committed mid-slide and dropped a frame.
  const handleSheetSnapStateChange = useCallback((state: 'peek' | 'collapsed' | 'full') => {
    const prev = sheetSnapStateRef.current;
    setSheetSnapState(state, true);

    // prev === state: sheets report their snap on mount too, and a fresh selection's initial
    // report always matches what was just set synchronously — without this guard, every new
    // selection would also trigger a (zero-magnitude, but still real) camera animation.
    // prev/state === 'full': no map is visible at full-screen, so there's nothing to shift.
    if (prev === state || prev === 'full' || state === 'full') return;
    // The snap was a SIDE EFFECT of the user's own map gesture (panning auto-peeks the open
    // sheet) — shifting the camera here would fight the pan already in their hand.
    if (suppressFrameSyncRef.current) return;
    // One of our own camera moves is flying (or about to start) to a view framed for the sheet that is coming: a sheet swap
    // reports its new sheet's snap as it mounts ("← Country" from a destination at bottom-screen mounts the country sheet at
    // half-screen), and the shift for it started a new camera animation, which cancelled the flight part-way: the
    // zoom-out to the country stopped at about zoom 5 instead of its default view.
    if (programmaticCameraMoveRef.current || pendingCameraMoveRef.current || cameraHoldUntilRef.current > Date.now()) return;
    // The user has already deliberately panned/zoomed away from home (either return-prompt is
    // currently showing) — skip the shift entirely rather than just protecting `home` from
    // it. Two reasons:
    //  1. The shift is a real, non-trivial camera displacement (a few tenths of a degree at
    //     destination zoom — a meaningful fraction of the 45%-of-screen pan-away threshold),
    //     so even leaving `home` untouched, applying it can nudge `region` back close enough
    //     to `home` to silently cross back under the threshold and hide the arrow anyway —
    //     home never got cleared, the map just got walked back into agreeing with it.
    //  2. "Keep the visible content anchored as the window resizes" only makes sense while
    //     the camera is still showing what the sheet opened to. Once the user has taken the
    //     camera somewhere themselves, any further automatic nudge is itself the map moving
    //     without being asked — which is exactly what "the location of the map shouldn't
    //     move" was meant to rule out, not just re-framing to a default view.
    if (returnPromptVisibleRef.current || destReturnPromptVisibleRef.current) return;

    const mapViewH = mapViewHRef.current || (H - BOTTOM_TAB_H);
    const windowCentreY = (s: 'peek' | 'collapsed') =>
      (s === 'peek' ? Math.max(40, mapViewH - PEEK_STRIP_H) : H / 2) / 2;
    const dy = windowCentreY(state as 'peek' | 'collapsed') - windowCentreY(prev as 'peek' | 'collapsed');
    if (Math.abs(dy) < 1) return;

    // Not away (checked above), so home is still accurate to shed and let the next idle
    // recapture wherever this settles — see fitCountryDefaultView's callers for the same
    // reasoning. A destination's home is instead moved straight to its default view for the new
    // window (see setDestHomeToDefault), so a pan before this shift settles can't become home.
    countryHomeRegionRef.current = null;
    if (selectedDestRef.current) setDestHomeToDefault(selectedDestRef.current, state === 'peek' ? 'full' : 'topHalf', true);
    else destHomeRegionRef.current = null;
    setTimeout(() => {
      setCountryHomeRegion(countryHomeRegionRef.current);
      setDestHomeRegion(destHomeRegionRef.current);
    }, SHEET_SETTLE_MS);
    destFlightInterruptedRef.current = false;

    regionHoldUntilRef.current = Date.now() + SHEET_SNAP_MS + 50;
    cameraRef.current?.moveBy({ x: 0, y: dy, animationMode: 'easeTo', animationDuration: SHEET_SNAP_MS });
  }, [setSheetSnapState, setDestHomeToDefault]);

  // ── Spot selection ──────────────────────────────────────────────────────────
  // hapticDone: openSpot gave the tap's haptic already (at the tap, not after the open sheet's slide off).
  const handleSpotPress = useCallback((spot: Spot, hapticDone = false) => {
    // First, so the tap is felt at once (it came after the selection's bookkeeping, at the end of this handler).
    if (!hapticDone) Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    cameraHoldUntilRef.current = Date.now() + SPOT_CAMERA_DELAY_MS;
    holdRegionForSlide(SLIDE_HOLD_MS);
    // Tapping a pin (rather than swiping the carousel) leaves any near context: a destination's spot then opens in that
    // destination's own context, and a standalone one starts its own near context.
    nearCtxRef.current = null;
    // Its destination — undefined for a STANDALONE spot, which has none and needs none selected.
    const dest = spotDestination(spot);
    const country = spotCountry(spot);
    if (!dest && !country) return;
    // Provenance: entered from an open destination context → back goes up to it. Entered by
    // free-zooming to spot level and tapping a teardrop with nothing selected → the X pill
    // zooms out to the destination's default view instead (the parent destination still gets
    // selected below as internal bookkeeping — SpotSheet needs it — but the user never
    // visited it, so back must not open its sheet). handleSearchSelect overrides after.
    // A standalone spot belongs to no destination, so it is always entered from the map: it never shows a destination's
    // back pill ("← Mildura" on Junction Park, opened from Mildura, read as if it were Mildura's), and its X closes to its
    // own area.
    if (!selectedDestRef.current || !dest) {
      setSpotOrigin('map');
    } else {
      setSpotOrigin('destination');
    }
    if (zoomTimerRef.current) { clearTimeout(zoomTimerRef.current); zoomTimerRef.current = null; }
    // Keep the parent destination selected so the country/destination breadcrumb stays present. A standalone spot has
    // none to select: it drops whichever destination was open (see the origin above) and a selected country that isn't
    // its own.
    if (dest && !isPastDestDefaultZoom(dest.id, camZoomRef.current)) beginSpotFlight(dest.id);
    else endSpotFlight();
    if (dest) {
      if (selectedDestRef.current?.id !== dest.id) {
        dropCountryIfForeign(dest.country);
        selectedDestRef.current = dest;
        setSelectedDest(dest);
      }
    } else {
      if (selectedDestRef.current) {
        selectedDestRef.current = null;
        setSelectedDest(null);
      }
      dropCountryIfForeign(country!);
    }
    // Re-tapping the ALREADY-focused spot's own pin (e.g. after panning away, which auto-peeks
    // the sheet) doesn't change spotFocusId — SpotSheet's carousel-jump effect is keyed off
    // that prop, so it never fires, and the sheet stays peeking instead of coming back to
    // half-screen. Bump collapseSignal explicitly to cover exactly that case (SpotSheet reacts
    // to it from 'peek' too, not just 'full' — see its own comment).
    if (spotFocusId === spot.id) setCollapseSheetSignal(c => c + 1);
    selectedSpotRef.current = spot;
    setSelectedSpot(spot);
    // Kick off SpotSheet's own hero-photo fetch right now, in parallel with the sheet's
    // slide-up/camera animation, instead of waiting for it to mount a render cycle later.
    prefetchWikiThumbnail(`spot_${spot.id}`, photoCache, spotPhotoTitle(spot), HEADER_PX);
    setSpotFocusId(spot.id);
    setMapState('context');
    setZoomedIntoDestination(true);
    showBreadcrumb(true);
    // Synchronous reset — see handleMarkerPress's own comment for why this can't wait on
    // SpotSheet's mount effect to report back. isFingerDraggingMap, not isMapInteracting — a
    // spot tapped while a previous pan is still coasting on momentum must still open collapsed
    // (see isFingerDraggingMap's own comment).
    const openPeeked = isFingerDraggingMap();
    setSheetSnapState(openPeeked ? 'peek' : 'collapsed');
    // The spot sheet opens at half-screen, where there is no breadcrumb: snap the gate there rather than ease it over the
    // slide, which showed a breadcrumb that was already up (the map had been panned) fading out (see handleMarkerPress).
    // Unless it was showing (the destination's sheet at bottom-screen): then it fades out as it was, as when a destination
    // is opened from there (fadeCrumbForNewSelection). Snapped off, it read as a flash.
    const crumbShowing = sheetCollapsedSV.value < 0.5 && Math.max(returnPromptProgress.value, destReturnPromptProgress.value, crumbPeekSV.value) > 0.05;
    if (!openPeeked && crumbShowing) fadeCrumbForNewSelection();
    else if (!openPeeked) {
      crumbPeekSV.value = 0;
      sheetCollapsedSV.value = 1;
      returnPromptProgress.value = 0; returnPromptVisibleRef.current = false;
      destReturnPromptProgress.value = 0; destReturnPromptVisibleRef.current = false;
    }
    // 280ms (down from 500) — tapping a new spot pin, the carousel itself is also sliding to
    // match (see SpotSheet's own focusSpotId effect), and the slower of the two dominates how
    // sluggish the combined transition reads.
    fitSpotView(spot, 'flyTo', 280);
  }, [showBreadcrumb, fitSpotView, spotFocusId, dropCountryIfForeign, fadeCrumbForNewSelection]);
  // Stable for the memoized SpotMarker pins (a two-finger gesture landing on a pin isn't a tap).
  // Reads handleSpotPress through a ref: it changes with every selection, and passing it straight through re-rendered every
  // spot pin on each open and close of a spot.
  const handleSpotPressRef = useRef(handleSpotPress);
  handleSpotPressRef.current = handleSpotPress;
  const onSpotPinPress = useCallback((spot: Spot) => { if (pressBlocked()) return; handleSpotPressRef.current(spot); }, [pressBlocked]);

  // Fired as the user swipes the spot carousel. Follows the focused spot with the map
  // (pan + pin highlight) WITHOUT touching spotFocusId, so the carousel isn't reset.
  const handleActiveSpotChange = useCallback((spot: Spot) => {
    selectedSpotRef.current = spot;
    setSelectedSpot(spot);
    // Suppress handleCameraChanged's peek-push for the duration of this camera move — same
    // reasoning as handleResetToDest's own suppressPeekPushRef use. Without it, swiping the
    // spot carousel could occasionally have this easeTo's own camera-changed events misread
    // as a fresh user map gesture (Mapbox doesn't always report isGestureActive:false on the
    // very first frame of a programmatic move), which dropped the sheet to "peek" and, as a
    // side effect, flashed the top country/destination breadcrumb pill mid-swipe even though
    // the sheet was still at bottom-screen/collapsed the whole time.
    suppressPeekPushRef.current = true;
    if (suppressPeekPushTimerRef.current) clearTimeout(suppressPeekPushTimerRef.current);
    suppressPeekPushTimerRef.current = setTimeout(() => { suppressPeekPushRef.current = false; }, 350);
    // Same guard, same reasoning, for the destination "return to home view" breadcrumb arrow —
    // this easeTo's own per-spot reframing reads as "panned away" against the destination-wide
    // destHomeRegion, which used to be worked around by blanket-hiding the arrow any time a
    // spot was selected at all (see showDestReturnPrompt's own history) — that also hid it
    // during a genuine user pan away from the destination with a spot open, which is exactly
    // when it's most useful. Suppressing only for the duration of this specific camera move
    // fixes the false positive without losing the real case.
    suppressDestReturnPromptRef.current = true;
    if (suppressDestReturnPromptTimerRef.current) clearTimeout(suppressDestReturnPromptTimerRef.current);
    suppressDestReturnPromptTimerRef.current = setTimeout(() => { suppressDestReturnPromptRef.current = false; }, 350);
    // 200ms (down from 400) — this fires continuously as the carousel settles on each card,
    // so it needs to keep pace with a quick swipe rather than visibly trail behind it.
    fitSpotView(spot, 'easeTo', 200);
  }, [fitSpotView]);

  // Provenance back for a laterally-entered spot ('map'/'search' origins, i.e. the back pill
  // shows a bare X rather than "‹ Name"): tear down the whole selection stack WITHOUT opening
  // the intermediate destination sheet the user never visited, but zoom out to the parent
  // destination's own default view rather than the pre-jump camera — "step back one level",
  // matching the drilled-down (‹ Name) case's zoom target even though no sheet reopens here.
  // The Explore sheet remounts (slide-up entrance) once the deferred clear below lands.
  // opts.cameraStarted: an X close started this close's camera move at the tap (see startXCloseCamera), so only the
  // selection and the pin plan change here; a second camera command mid-flight would restart the fly-to.
  const handleCloseSpotToDestinationView = useCallback((opts?: { cameraStarted?: boolean }) => {
    const cameraStarted = (opts as { cameraStarted?: boolean } | undefined)?.cameraStarted === true;
    // In a near context, close to the ANCHOR's area, not that of whichever neighbour's card is showing.
    const spot = nearCtxRef.current?.anchor ?? selectedSpotRef.current;
    // A standalone spot closes to ITS OWN area, never to whichever unrelated destination happens to be selected.
    const standalone = spot && !spot.destinationId ? spot : null;
    const dest = standalone ? undefined : (selectedDestRef.current ?? (spot ? spotDestination(spot) : undefined));
    if (zoomTimerRef.current) { clearTimeout(zoomTimerRef.current); zoomTimerRef.current = null; }
    selectedSpotRef.current = null;
    setSelectedSpot(null);
    setSpotFocusId(null);
    setMapState('world');
    setZoomedIntoDestination(false);
    showBreadcrumb(false);
    selectedCountryRef.current = null;
    // Cleared synchronously — see handleCloseCountry for the full reasoning. In short: this
    // state gates the sheet, the border highlight and the Explore sheet that replaces them,
    // so deferring it made the whole exit read as laggy. The 280ms was there to let the back
    // pill fade out first, but the pill is a far smaller thing to lose than a responsive
    // dismiss, and ExploreSheet animates itself in over the swap regardless.
    selectedDestRef.current = null;
    setSelectedDest(null);
    setSelectedCountry(null);
    // Target: the destination's default view — unless already zoomed out past it (see
    // isZoomedOutBeyond).
    if (dest && !isZoomedOutBeyond(latDeltaToZoom(getDestZoomDelta(dest)))) {
      beginClosePlan(destDefaultCamera(dest, 'topHalf').zoom, 500);   // see planZoomTarget (a no-op unless this zooms out)
      if (!cameraStarted) fitDestinationDefaultView(dest, 'flyTo', 'topHalf');
    } else if (standalone) {
      const cam = destDefaultCamera(standaloneSpotArea(standalone), 'topHalf');
      if (!isZoomedOutBeyond(cam.zoom)) {
        beginClosePlan(cam.zoom, 500);
        if (!cameraStarted) afterSheetSlideIn(() => {
          beginProgrammaticCameraMove(500);
          setCameraShortest({
            centerCoordinate: [cam.lng, cam.lat], zoomLevel: cam.zoom, animationDuration: 500, animationMode: 'easeTo',
          });
        });
      } else {
        releaseHeldSelection();
      }
    } else {
      releaseHeldSelection();
    }
  }, [showBreadcrumb, fitDestinationDefaultView, isZoomedOutBeyond, releaseHeldSelection, beginClosePlan, destDefaultCamera, beginProgrammaticCameraMove, holdSheetUntilCamera, afterSheetSlideIn]);

  // Closing the spot sheet INTO its parent destination sheet (still selected), re-centering
  // the camera on the destination's default zoomed-in view (the destination sheet opens at half-screen). Only ever called
  // for deliberate upward navigation — the provenance router below decides whether "close" means this.
  const handleCloseSpotToDestination = useCallback(() => {
    // Deliberate upward move from a laterally-entered spot: the destination inherits the
    // lateral provenance, so its own X pill zooms out to the country's default view instead
    // of reopening a country sheet the user never visited.
    if (spotOrigin !== 'destination') setDestOrigin('map');
    selectedSpotRef.current = null;
    setSelectedSpot(null);
    setSpotFocusId(null);
    setMapState('context');
    // Synchronous reset — see handleMarkerPress's own comment for why. Mirrors the snap state the remounting
    // DestinationSheet opens to.
    setSheetSnapState('collapsed');
    // Always lands on the destination's default view, however far out the user has zoomed —
    // this is deliberate upward navigation ("‹ Destination"), not the bare-X close
    // isZoomedOutBeyond's stay-put rule is for.
    if (selectedDest) {
      // Suppress both handleCameraChanged's peek-push and the destination "return to home
      // view" breadcrumb prompt for the duration of this camera move — same reasoning as
      // handleMarkerPress/handleResetToDest's own use of these guards. Unlike
      // handleMarkerPress's fresh-open case, destHomeRegion is already set here (the
      // destination sheet was open underneath the spot sheet the whole time), so the
      // `!destHomeRegion` short-circuit in showDestReturnPrompt doesn't cover this camera
      // move on its own: easeTo-ing back from the spot's own tight zoom genuinely reads as
      // "panned away" against that already-captured home region until it settles, which was
      // flashing the breadcrumb pill over the half-screen destination sheet every time a spot
      // was closed back to its destination.
      suppressPeekPushRef.current = true;
      if (suppressPeekPushTimerRef.current) clearTimeout(suppressPeekPushTimerRef.current);
      suppressPeekPushTimerRef.current = setTimeout(() => { suppressPeekPushRef.current = false; }, 650 + BACK_CAMERA_DELAY_MS);
      suppressDestReturnPromptRef.current = true;
      if (suppressDestReturnPromptTimerRef.current) clearTimeout(suppressDestReturnPromptTimerRef.current);
      suppressDestReturnPromptTimerRef.current = setTimeout(() => { suppressDestReturnPromptRef.current = false; }, 650 + BACK_CAMERA_DELAY_MS);
      // Neither snap this can land on leaves the bottom-screen strip showing, so 'topHalf'.
      setDestHomeToDefault(selectedDest, 'topHalf');
      // Plan the pins at the view this lands on from the tap, as an X close does (see beginBackPlan) — only when it zooms out.
      const target = destDefaultCamera(selectedDest, 'topHalf').zoom;
      if (target < camZoomRef.current - ZOOM_EPSILON) {
        // The destination sheet mounts once the camera lands, not during the zoom-out (see destAfterCamera).
        holdSheetUntilCamera(500, target);
        beginBackPlan(target, 500 + BACK_CAMERA_DELAY_MS);
      }
      // The zoom-out starts once the spot sheet has slid away and the destination sheet has slid up: running in the same
      // frames as the two sheets made both stutter (as the camera flight did for a pin tap's slide-in).
      cameraAfterCommitRef.current = true;   // the camera starts the frame after the swap commits (see afterSheetSlideIn)
      fitDestinationDefaultView(selectedDest, 'flyTo', 'topHalf');
    }
  }, [spotOrigin, selectedDest, fitDestinationDefaultView, setSheetSnapState, setDestHomeToDefault, destDefaultCamera, holdSheetUntilCamera, beginBackPlan]);

  // Spot close/back, provenance-routed: entered from the destination → return to it;
  // entered laterally (map tap at spot zoom, or search) → back to the map as it was.
  const handleCloseSpot = useCallback((toCollapsed?: boolean) => {
    if (spotOrigin === 'destination') handleCloseSpotToDestination();
    else handleCloseSpotToDestinationView();
  }, [spotOrigin, handleCloseSpotToDestination, handleCloseSpotToDestinationView]);

  // Same one-shot clearing for CountrySheet's mount hints.
  useEffect(() => {
    if (countryInitialTab || countryInitialSnap) {
      setCountryInitialTab(undefined);
      setCountryInitialSnap(undefined);
    }
  }, [countryInitialTab, countryInitialSnap]);


  const handleZoomToCountry = useCallback(() => {
    if (!crumb) return;
    const dests  = DESTINATIONS.filter(d => d.country === crumb.country);
    const center = getCountryCenter(crumb.countryCode);
    const cluster: CountryCluster = {
      country:      crumb.country,
      countryCode:  crumb.countryCode,
      latitude:     center?.latitude  ?? selectedSpot?.coordinates.latitude ?? selectedDest!.coordinates.latitude,
      longitude:    center?.longitude ?? selectedSpot?.coordinates.longitude ?? selectedDest!.coordinates.longitude,
      count:        dests.length,
      minRank:      Math.min(...dests.map(d => d.rank)),
      visitedCount: dests.filter(d => visitIndex.isDestVisited(d.id)).length,
    };
    // Only the camera moves: it flies out to the country's default view, and the selection, its sheet and the breadcrumb
    // all stay as they are (it used to open the country's sheet, closing the destination or spot). The destination
    // segment then offers the way back. Framing follows the sheet's current snap, as for the other breadcrumb resets.
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    // The fly's own camera-changed events must not read as a user gesture and drop the sheet to peek.
    suppressPeekPushRef.current = true;
    if (suppressPeekPushTimerRef.current) clearTimeout(suppressPeekPushTimerRef.current);
    suppressPeekPushTimerRef.current = setTimeout(() => { suppressPeekPushRef.current = false; }, 900);
    // Pins planned for the country's view from the tap, with the selection kept, so they don't clump on the way out
    // (the same plan as the "← Country" back pill).
    const target = countryTargetZoom(cluster);
    if (target !== null) beginBackPlan(target, 1000);
    fitCountryDefaultView(cluster, 'flyTo', sheetSnapStateRef.current === 'peek' ? 'full' : 'topHalf');
  }, [crumb, selectedSpot, selectedDest, visitIndex, countryTargetZoom, beginBackPlan, fitCountryDefaultView]);

  // Provenance back for a laterally-entered destination ('map'/'search' origin, i.e. the back
  // pill shows a bare X rather than "‹ Country"): tear down the whole selection stack, and
  // zoom out to the parent country's own default view — same "step back one level" as the
  // spot equivalent above, and the same cluster-rebuilding handleCloseDestinationSheetToCountry
  // uses, just without actually selecting the country (no sheet reopens here).
  // opts.cameraStarted: see handleCloseSpotToDestinationView.
  const handleCloseDestinationToCountryView = useCallback((opts?: { cameraStarted?: boolean }) => {
    if (!selectedDest) return;
    const cameraStarted = (opts as { cameraStarted?: boolean } | undefined)?.cameraStarted === true;
    const dest = selectedDest;
    setMapState('world');
    setZoomedIntoDestination(false);
    showBreadcrumb(false);
    selectedSpotRef.current = null;
    setSelectedSpot(null);
    setSpotFocusId(null);
    if (zoomTimerRef.current) { clearTimeout(zoomTimerRef.current); zoomTimerRef.current = null; }
    // Synchronous, same reasoning as handleCloseCountry.
    selectedDestRef.current = null;
    setSelectedDest(null);
    // Search (unlike a drilled-down entry) fabricates a selected country to key pin
    // eligibility while the destination is open — see handleSearchSelect. Left set, it makes
    // the country sheet reappear here (this path deliberately opens no sheet) with the
    // breadcrumb already hidden and the map's search bar visible but untouchable. Cleared
    // the same way handleCloseSpotToDestinationView does; the Explore sheet remounts instead.
    selectedCountryRef.current = null;
    setSelectedCountry(null);
    // (The south-limit glide-back is held off for this zoom-out by fitDestinationDefaultView
    // itself — see programmaticCameraMoveRef.)
    // Not a fit to the parent country: countries vary too much in size (closing the Grand Canyon
    // would fling out to the whole USA, closing a Monaco-sized place to barely anything). Instead
    // zoom out to HALF the destination's own default zoom level, centred on the destination in the
    // area above the Explore sheet's bottom strip ('full' framing) — the same step-back rule the
    // country close uses, applied one level down.
    // Unless the user is already zoomed out past that half zoom, in which case the camera stays
    // put (see isZoomedOutBeyond). 0.5 matches the zoomFactor passed below.
    if (isZoomedOutBeyond(latDeltaToZoom(getDestZoomDelta(dest)) * 0.5)) {
      releaseHeldSelection();
      return;
    }
    // Plan for the zoomed-out view from the first frame, so the pins it won't have fade out DURING the zoom (see
    // planZoomTarget) rather than after it settles.
    beginClosePlan(destDefaultCamera(dest, 'full', 0.5).zoom, 600);
    if (!cameraStarted) fitDestinationDefaultView(dest, 'flyTo', 'full', 600, 0.5);
  }, [selectedDest, showBreadcrumb, fitDestinationDefaultView, isZoomedOutBeyond, releaseHeldSelection, beginClosePlan, destDefaultCamera, holdSheetUntilCamera]);

  // Closing the destination sheet INTO its country view. `toCollapsed` (set when this
  // fires from a swipe-down while the destination sheet was itself collapsed) lands the
  // country sheet in its own collapsed view too. Only ever called for deliberate upward
  // navigation — the provenance router below decides whether "close" means this.
  // The country a destination belongs to, as the pills build it (CountrySheet remounts from it).
  const countryClusterOf = useCallback((dest: Destination): CountryCluster => {
    const dests  = DESTINATIONS.filter(d => d.country === dest.country);
    const center = getCountryCenter(dest.countryCode);
    return {
      country:      dest.country,
      countryCode:  dest.countryCode,
      latitude:     center?.latitude  ?? dest.coordinates.latitude,
      longitude:    center?.longitude ?? dest.coordinates.longitude,
      count:        dests.length,
      minRank:      Math.min(...dests.map(d => d.rank)),
      visitedCount: dests.filter(d => visitIndex.isDestVisited(d.id)).length,
    };
  }, [visitIndex]);
  // "← Country"'s zoom-out starts at the tap, as the destination sheet slides off: the camera is native and costs the
  // sheets nothing, and waiting for the sheets (the destination's slide off, the country's rise, then a map idle) held the
  // map still for most of a second. The pins plan at the country's view from the tap (the back plan), the destination
  // still selected; the selection itself changes once the country sheet has risen (handleCloseDestinationSheetToCountry).
  // `countryBackCameraRef` holds the destination whose zoom-out has started, so that step does not start it again.
  const countryBackCameraRef = useRef<string | null>(null);
  // The pins' plan for the country is set at the tap but rendered only once the destination sheet has slid off: a React
  // commit while a sheet slides re-applies its position from a moment before (see shadowSync.tsx), and on the phone the
  // plan's render landed near the end of the slide, so the sheet, already off the screen, showed again for a frame.
  const countryBackPlanPendingRef = useRef(false);
  const flushCountryBackPlan = useCallback(() => {
    if (!countryBackPlanPendingRef.current) return false;
    countryBackPlanPendingRef.current = false;
    setHeldSelTick(t => t + 1);
    return true;
  }, []);
  const startCountryBackZoom = useCallback(() => {
    const dest = selectedDestRef.current;
    if (!dest || selectedSpotRef.current) return;
    const cluster = countryClusterOf(dest);
    const target = countryTargetZoom(cluster);
    // The pins plan for the country too (navTarget, a plan prewarmed while the destination's sheet was open), so the
    // destination's own pin, drawn at every zoom while it is selected, does not ride the zoom-out and fade after it.
    const from: NavSel = { country: selectedCountryRef.current?.countryCode ?? null, dest: dest.id, spot: null };
    navTargetRef.current = { from, to: { country: cluster.countryCode, dest: null, spot: null }, country: cluster, dest: null };
    if (target !== null) { beginBackPlan(target, COUNTRY_BACK_ZOOM_MS, false); countryBackPlanPendingRef.current = true; }
    countryBackCameraRef.current = dest.id;
    fitCountryDefaultView(cluster, 'flyTo', 'topHalf', COUNTRY_BACK_ZOOM_MS);
  }, [countryClusterOf, countryTargetZoom, beginBackPlan, fitCountryDefaultView]);

  const handleCloseDestinationSheetToCountry = useCallback((toCollapsed?: boolean) => {
    // The pins' plan renders first (it waited for the slide off), the country sheet's mount a frame later, in its own commit.
    if (flushCountryBackPlan()) { requestAnimationFrame(() => closeDestToCountryRef.current(toCollapsed)); return; }
    if (!selectedDest) return;
    const cameraStarted = countryBackCameraRef.current === selectedDest.id;
    countryBackCameraRef.current = null;
    // Start the destination sheet's slide off now, on the UI thread, as an X does, rather than when the swap's render
    // commits: that render (the country sheet mounting) held the slide, and with it the whole response to the tap, back.
    // Only where the swap will animate (the same test as the swap itself: a resting sheet, the map not being dragged), so
    // the sheet never slides away without the country sheet taking its place.
    if (sheetSnapStateRef.current !== 'full' && sheetPose.get() !== null && !isMapInteracting()) destLeaveEarlySV.value = destLeaveEarlySV.value + 1;
    if (zoomTimerRef.current) { clearTimeout(zoomTimerRef.current); zoomTimerRef.current = null; }
    if (toCollapsed) setCountryInitialSnap('collapsed');

    // Rebuild the country cluster so CountrySheet can remount
    const cluster = countryClusterOf(selectedDest);
    // Two steps, so the country sheet's rise has its frames to itself:
    //  1. Now (light): the country sheet mounts (sheetOverride) and slides up. The destination is still selected; the
    //     camera is already zooming out, the pins planned for the country (startCountryBackZoom, from the tap).
    //  2. Once it has slid up: the selection changes (handleCountryPress, the same cluster object, so nothing re-plans).
    // All at the back tap, the pins' re-plan (the whole country's photo pins, their images made on the UI thread) landed in
    // the same render as the sheet's mount, and the camera flew under its slide: on the phone the screen froze for about a
    // third of a second after the destination sheet had gone, then the sheet showed up already halfway up and the map jumped.
    const from: NavSel = { country: selectedCountryRef.current?.countryCode ?? null, dest: selectedDestRef.current?.id ?? null, spot: selectedSpotRef.current?.id ?? null };
    setSheetOverride({ cluster });
    holdRegionForSlide(COUNTRY_MOUNT_SLIDE_DELAY_MS + COUNTRY_BACK_SLIDE_MS + 60);
    setTimeout(() => {
      setSheetOverride(null);
      // Only if nothing else was selected in between (a stale back must not undo a newer selection).
      if (!sameNavSel(from, { country: selectedCountryRef.current?.countryCode ?? null, dest: selectedDestRef.current?.id ?? null, spot: selectedSpotRef.current?.id ?? null })) return;
      const to: NavSel = { country: cluster.countryCode, dest: null, spot: null };
      navTargetRef.current = { from, to, country: cluster, dest: null };
      // A zoom-out that has already landed keeps its pins as they stand (planLandedRef) through the selection change.
      if (cameraStarted && planLandedRef.current) planLandedRef.current = to;
      if (!cameraStarted) {
        const target = countryTargetZoom(cluster);
        if (target !== null) beginBackPlan(target, BACK_CAMERA_DELAY_MS + 500);
      }
      handleCountryPress(cluster, 'flyTo', false, { cameraStarted: true });
      if (!cameraStarted) runCameraAfterPins(() => fitCountryDefaultView(cluster, 'flyTo', 'topHalf'));
    }, COUNTRY_MOUNT_SLIDE_DELAY_MS + COUNTRY_BACK_SLIDE_MS + 20);
  }, [selectedDest, savedDestinations, handleCountryPress, countryClusterOf, countryTargetZoom, beginBackPlan, isMapInteracting, fitCountryDefaultView, runCameraAfterPins, flushCountryBackPlan]);
  const closeDestToCountryRef = useRef(handleCloseDestinationSheetToCountry);
  closeDestToCountryRef.current = handleCloseDestinationSheetToCountry;

  // The breadcrumb's own back-return while a country (and no destination) is selected: just
  // re-centre the camera, leaving the sheet exactly where it is. So the framing has to follow
  // the sheet's CURRENT snap rather than assume one — in practice that's bottom-screen, since
  // panning the map (the thing that reveals this control) also peeks the sheet, but reading
  // the live state keeps the two in agreement however the user got here.
  const handleResetToCountry = useCallback(() => {
    if (!selectedCountryRef.current) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    // "Home" was captured under whichever framing the country was first opened in, and the
    // two framings settle on cameras a good ~120px apart. Drop it so the next idle recaptures
    // wherever we actually land, otherwise every later pan-away check measures against a
    // position the user is no longer at. Safe to null: showReturnPrompt reads false while
    // it's unset, which is right — we're returning home — and the breadcrumb itself stays put
    // because the peeking sheet holds its gate open independently.
    countryHomeRegionRef.current = null;
    setCountryHomeRegion(null);
    fitCountryDefaultView(
      selectedCountryRef.current,
      'easeTo',
      sheetSnapStateRef.current === 'peek' ? 'full' : 'topHalf',
    );
  }, [fitCountryDefaultView]);

  const handleResetToDest = useCallback(() => {
    // The country segment's zoom-out (handleZoomToCountry) planned the pins at the country's view and, once it landed, kept
    // that plan, since the selection did not change. Coming back in it must end: kept, it held the spot pins at the
    // country's zoom, so only the destination's pin showed, not its spots.
    releaseSpotCloseTarget();
    // A standalone spot has no destination: this segment recentres on the spot instead.
    if (selectedSpot && (!selectedSpot.destinationId || nearCtxRef.current)) {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      suppressPeekPushRef.current = true;
      if (suppressPeekPushTimerRef.current) clearTimeout(suppressPeekPushTimerRef.current);
      suppressPeekPushTimerRef.current = setTimeout(() => { suppressPeekPushRef.current = false; }, 650);
      fitSpotView(selectedSpot, 'flyTo', 400);
      return;
    }
    if (!selectedDest) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    // Deliberately a no-op on whatever sheet is currently showing (spot or destination) —
    // this breadcrumb segment only recenters the camera. It used to also close an open spot
    // sheet back to its destination, but that coupled an unrelated camera control to sheet
    // navigation and could leave the destination sheet failing to remount cleanly underneath.
    // This re-centers the camera WITHOUT changing what's selected — the sheet (peeking or
    // not) should stay exactly as it is. Suppress handleCameraChanged's peek-push for the
    // duration so the camera-changed events this animation itself fires can't be misread as
    // a fresh user gesture and shift the sheet's snap state as a side effect.
    suppressPeekPushRef.current = true;
    if (suppressPeekPushTimerRef.current) clearTimeout(suppressPeekPushTimerRef.current);
    suppressPeekPushTimerRef.current = setTimeout(() => { suppressPeekPushRef.current = false; }, 650);
    // Framing follows the sheet's CURRENT snap, since this handler deliberately doesn't move
    // it — same reasoning as handleResetToCountry. Home moves to the default view for that
    // framing (see setDestHomeToDefault), otherwise later pan-away checks measure against a
    // position the camera has left.
    const framing = sheetSnapStateRef.current === 'peek' ? 'full' : 'topHalf';
    setDestHomeToDefault(selectedDest, framing);
    destFlightInterruptedRef.current = false;
    // From the destination's default zoom or closer in, an ease (no zoom-out arc): flyTo swings out in mid-flight, below
    // the destination's zoom, so its pin came back over the spot pins for a moment and then faded away again on landing.
    // From further out, the fly still reads best (a long way in).
    const atOrInside = !isZoomedOutBeyond(destDefaultCamera(selectedDest, framing).zoom);
    fitDestinationDefaultView(selectedDest, atOrInside ? 'easeTo' : 'flyTo', framing);
  }, [selectedDest, selectedSpot, fitSpotView, fitDestinationDefaultView, setDestHomeToDefault, releaseSpotCloseTarget, isZoomedOutBeyond, destDefaultCamera]);

  // opts.cameraStarted: see handleCloseSpotToDestinationView.
  const handleCloseCountry = useCallback((opts?: { cameraStarted?: boolean }) => {
    if (!selectedCountryRef.current) return;
    const cameraStarted = (opts as { cameraStarted?: boolean } | undefined)?.cameraStarted === true;
    const cluster = selectedCountryRef.current;
    selectedCountryRef.current = null;
    showBreadcrumb(false);
    // Without this, mapState could be left at 'sheet' (set by onExpand whenever the country
    // sheet was viewed full-screen) with nothing to reset it back — the search bar's
    // pointerEvents gate (`mapState === 'world' && !selectedCountry`) would then stay
    // 'none' even after the country closes, making it look unresponsive/never came back.
    setMapState('world');
    // Cleared synchronously, not on a 280ms timer as this used to be. That delay existed to
    // let a sheet slide out first, but nothing slides on this path: the X pill calls straight
    // in here rather than going through CountrySheet's own dismiss, so those 280ms were dead
    // latency — and `selectedCountry` gates all three things the user sees at once (the
    // border highlight, the country sheet, and the Explore sheet that replaces it), so the
    // whole close read as laggy. ExploreSheet still animates itself up from off-screen on
    // mount, which covers the swap.
    setSelectedCountry(null);
    // Both camera paths below hold off the south-limit glide-back for the duration of the
    // zoom-out — see programmaticCameraMoveRef's own comment for why it'd otherwise stall it.
    // Zoom out to HALF the zoom level of the country's own default (topHalf-framed) view,
    // rather than always the fixed world/globe home view — reads as "step back from this
    // country" rather than "reset the whole map", matching the destination/spot X cases'
    // "zoom out to the parent's default view" rule one level further (there's no parent above
    // a country, so this halves the zoom instead of jumping to a specific level).
    // fitCountryDefaultView's own bounds-fit is native and doesn't expose a JS zoom value
    // directly, but by the time X is pressed on an open country sheet, that fit has already
    // settled and been cached (see fitCountryDefaultView/handleMapIdle) — read the exact
    // value from there. The world-view fallback below only matters in the practically
    // unreachable case where the cache is missing (e.g. mapViewH changed underneath it).
    //
    // Already zoomed out past whichever of those two targets applies, though, the camera stays
    // put (see isZoomedOutBeyond).
    const mapViewH = mapViewHRef.current || (H - BOTTOM_TAB_H);
    const cached = countryCamCacheRef.current[`${cluster.countryCode}:topHalf`];
    const hasCached = !!cached && cached.mapH === mapViewH;
    if (isZoomedOutBeyond(hasCached ? cached.zoom / 2 : latDeltaToZoom(WORLD_HOME_LATDELTA))) {
      releaseHeldSelection();
      return;
    }
    beginClosePlan(hasCached ? cached.zoom / 2 : latDeltaToZoom(WORLD_HOME_LATDELTA), 600);   // see planZoomTarget
    if (cameraStarted) return;
    if (hasCached) {
      afterSheetSlideIn(() => {
        beginProgrammaticCameraMove(600);
        setCameraShortest({
          centerCoordinate: [cached.lng, cached.lat],
          zoomLevel: cached.zoom / 2,
          animationDuration: 600,
          animationMode: 'easeTo',
        });
      });
      return;
    }
    animateCamera({ latitude: 20, longitude: regionRef.current.longitude, latitudeDelta: WORLD_HOME_LATDELTA, longitudeDelta: WORLD_HOME_LATDELTA }, 600);
  }, [showBreadcrumb, animateCamera, beginProgrammaticCameraMove, isZoomedOutBeyond, releaseHeldSelection, beginClosePlan, holdSheetUntilCamera, afterSheetSlideIn]);

  // `openPeeked` is for returning UP to a country from a destination via the breadcrumb: the
  // sheet opens in bottom-screen/peek instead of half-screen, and the map is framed for the
  // whole visible screen to match. The two must move together — see fitCountryDefaultView.
  const handleCountryPress = useCallback((
    cluster: CountryCluster,
    cameraMode: 'easeTo' | 'flyTo' = 'easeTo',
    openPeeked = false,
    opts?: { cameraStarted?: boolean },   // "← Country" started this move at the tap (see handleCloseDestinationSheetToCountry)
  ) => {
    lastCountryPressRef.current = Date.now();
    selectedCountryRef.current = cluster;
    countryHomeRegionRef.current = null;
    setCountryHomeRegion(null);
    returnPromptProgress.value = 0; returnPromptVisibleRef.current = false;
    selectedDestRef.current = null;
    setSelectedDest(null);
    selectedSpotRef.current = null;
    setSelectedSpot(null);
    setSpotFocusId(null);
    setMapState('world');
    setZoomedIntoDestination(false);
    setSelectedCountry(cluster);
    showBreadcrumb(true);
    // Synchronous reset — see handleMarkerPress's own comment for why this can't wait on
    // CountrySheet's own mount effect to report back. isFingerDraggingMap, not isMapInteracting
    // (see its own comment) — a tap must still open collapsed even mid-momentum.
    setCountryInitialSnap(openPeeked ? 'peek' : undefined);
    setSheetSnapState(openPeeked || isFingerDraggingMap() ? 'peek' : 'collapsed');
    if (!opts?.cameraStarted) holdRegionForSlide(SLIDE_HOLD_MS);   // a back's is held from its tap
    // The back tap's follow-up (cameraStarted) is silent: the tap itself already gave the haptic.
    if (!opts?.cameraStarted) Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    // The camera starts once the map has drawn the selection (its border highlight, its pins), not at the tap: started at
    // once, the flight's own tile loading kept the highlight waiting until the camera had landed. A short wait at most
    // (runCameraAfterPins: the map's next idle, or CAMERA_AFTER_PINS_MAX_MS).
    if (!opts?.cameraStarted) {
      const target = openPeeked ? null : countryTargetZoom(cluster);
      if (target !== null) beginZoomInTier(cluster.countryCode, target); else endZoomInTier();
      runCameraAfterPins(() => fitCountryDefaultView(cluster, cameraMode, openPeeked ? 'full' : 'topHalf'));
    }
    // Kick off CountrySheet's own header-photo fetch right now, in parallel with the sheet's
    // slide-up/camera animation, instead of waiting for CountrySheet to mount and run its own
    // effect a render cycle later — same top-destination lookup CountrySheet uses for its
    // header (its own article is almost always just the flag, not a real photo; see its
    // header-photo effect's comment).
    const topDest = DESTINATIONS
      .filter(d => d.country === cluster.country)
      .sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name))[0];
    const cacheKey = `country_${cluster.countryCode}`;
    if (topDest) prefetchWikiThumbnail(cacheKey, photoCache, topDest.name, HEADER_PX, cluster.country);
    else prefetchWikiThumbnail(cacheKey, photoCache, cluster.country, HEADER_PX);
  }, [showBreadcrumb, animateCamera, fitCountryDefaultView, setSheetSnapState, runCameraAfterPins, countryTargetZoom, beginZoomInTier, endZoomInTier]);

  // Closing from the back pill's X while a sheet is half-screen or bottom-screen: let it slide
  // off the bottom first (exitSignal → the sheets' own slide-out), and only then run the actual
  // close — which unmounts it — so it leaves rather than vanishing. Full-screen never gets here
  // (the pill collapses instead), but run immediately if it ever does.
  const [sheetExitSignal, setSheetExitSignal] = useState(0);
  const sheetExitingRef = useRef(false);
  const SHEET_EXIT_MS = 180;
  // The open sheet (destination, spot or country) slides out on the UI thread (sheetExitSV) without a re-render here or in
  // the sheet, and the close runs when its slide has finished (onSheetExited) rather than after a timer. Bumping sheetExitSignal (state)
  // re-rendered the whole map screen and the sheet first, which delayed the slide by 240–370 ms after the X tap.
  const sheetExitSV = useSharedValue(0);
  const sheetKindRef = useRef<'country' | 'dest' | 'spot' | null>(null);
  const sheetExitActionRef = useRef<(() => void) | null>(null);
  const onSheetExited = useCallback(() => {
    const action = sheetExitActionRef.current;
    sheetExitActionRef.current = null;
    sheetExitingRef.current = false;
    action?.();
  }, []);
  // fromFull: slide the sheet off from full screen too (opening a spot from a destination's full-screen grid: "Map view").
  // Otherwise a full-screen sheet has nothing to slide off over, and the action runs at once.
  const closeWithSheetExit = useCallback((action: () => void, fromFull = false) => {
    if (sheetExitingRef.current) return;
    if (sheetSnapStateRef.current === 'full' && !fromFull) { action(); return; }
    sheetExitingRef.current = true;
    holdRegionForSlide(SHEET_EXIT_MS + 40);
    if (sheetKindRef.current) {
      sheetExitActionRef.current = action;
      sheetExitSV.value = sheetExitSV.value + 1;
      return;
    }
    setSheetExitSignal(c => c + 1);
    setTimeout(() => { sheetExitingRef.current = false; action(); }, SHEET_EXIT_MS + 20);
  }, []);

  // Destination close/back, provenance-routed: drilled down from the country → back up to it;
  // entered laterally (map pin tap with nothing selected, or search) → zoom out to half the
  // destination's own zoom level instead, no fabricated country sheet in between.
  const handleCloseDestinationSheet = useCallback((toCollapsed?: boolean) => {
    // Back up to the country's sheet: the destination's slides all the way off first, then the country's rises (see openSpot).
    if (destOrigin === 'country') {
      if (sheetExitingRef.current) return;
      startCountryBackZoom();
      closeWithSheetExit(() => handleCloseDestinationSheetToCountry(toCollapsed), true);
    } else handleCloseDestinationToCountryView();
  }, [destOrigin, handleCloseDestinationSheetToCountry, handleCloseDestinationToCountryView, closeWithSheetExit, startCountryBackZoom]);

  // Sheet transitions by direction. Going IN a level (country -> destination, destination or country -> spot) is the quick
  // swap: the old sheet slides down as the new one rises (see the sheet swaps below). Going back OUT (spot -> destination,
  // destination -> country) is sequential: the open sheet slides all the way off first (closeWithSheetExit), and only then
  // is the parent's sheet mounted, to rise from the bottom in its place.
  const openSpot = useCallback((spot: Spot) => {
    // Except from full screen ("Map view" from a destination's spot grid), which has no resting pose for the swap to slide
    // from (sheetPose is null): the sheet slides down first, rather than vanishing as the spot sheet rises.
    const sheetUp = sheetKindRef.current === 'dest' || sheetKindRef.current === 'country';
    if (sheetUp && sheetSnapStateRef.current === 'full' && !isMapInteracting()) {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);   // at the tap, not after the slide off
      closeWithSheetExit(() => handleSpotPress(spot, true), true);
    } else handleSpotPress(spot);
  }, [closeWithSheetExit, handleSpotPress, isMapInteracting]);

  // The pills under the back/X row at half-screen and peek: "← Parent" always opens the parent's sheet (a spot's
  // destination, a destination's country), however the user got here, and X always closes to the map.
  // The back pill: one level up. From a destination the country's sheet replaces it in one swap (see "Sheet swaps": the
  // outgoing sheet slides down while the country's rises in its place); from a spot the spot sheet slides off first and the
  // destination's then rises (see openSpot).
  const handleUpNav = useCallback(() => {
    if (pressBlocked()) return;   // a pinch finger lifting over the pill is not a press
    if (sheetExitingRef.current) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    // Going out a level: the sheet slides all the way off, then the parent's rises (see openSpot).
    if (selectedSpot) { if (selectedDest) closeWithSheetExit(() => handleCloseSpotToDestination(), true); }
    else if (selectedDest) { startCountryBackZoom(); closeWithSheetExit(() => handleCloseDestinationSheetToCountry(), true); }
  }, [selectedSpot, selectedDest, handleCloseSpotToDestination, handleCloseDestinationSheetToCountry, closeWithSheetExit, startCountryBackZoom]);
  // The X pill: close to the map (the sheet slides off first, then the camera steps back; see the *View closes).
  // The zoom an X close will fly out to (the same rules as the close handlers), or null where the camera stays put.
  const xCloseTargetZoom = useCallback((): number | null => {
    const sel = selectedSpotRef.current;
    if (sel) {
      const spot = nearCtxRef.current?.anchor ?? sel;
      const standalone = !spot.destinationId ? spot : null;
      const dest = standalone ? undefined : (selectedDestRef.current ?? spotDestination(spot));
      if (dest && !isZoomedOutBeyond(latDeltaToZoom(getDestZoomDelta(dest)))) return destDefaultCamera(dest, 'topHalf').zoom;
      if (dest || !standalone) return null;
      const z = destDefaultCamera(standaloneSpotArea(standalone), 'topHalf').zoom;
      return isZoomedOutBeyond(z) ? null : z;
    }
    const dest = selectedDestRef.current;
    if (dest) return isZoomedOutBeyond(latDeltaToZoom(getDestZoomDelta(dest)) * 0.5) ? null : destDefaultCamera(dest, 'full', 0.5).zoom;
    const cluster = selectedCountryRef.current;
    if (!cluster) return null;
    const cached = countryCamCacheRef.current[`${cluster.countryCode}:topHalf`];
    const z = cached && cached.mapH === (mapViewHRef.current || (H - BOTTOM_TAB_H)) ? cached.zoom / 2 : latDeltaToZoom(WORLD_HOME_LATDELTA);
    return isZoomedOutBeyond(z) ? null : z;
  }, [isZoomedOutBeyond, destDefaultCamera]);
  // The X close's camera move, started at the tap together with the sheet's slide-off (both run on the UI thread), the
  // same move each close handler makes when it runs on its own (handleCloseSpotToDestinationView,
  // handleCloseDestinationToCountryView, handleCloseCountry: keep the three in step). Returns whether a move started.
  const startXCloseCamera = useCallback((): boolean => {
    const sel = selectedSpotRef.current;
    if (sel) {
      const spot = nearCtxRef.current?.anchor ?? sel;
      const standalone = !spot.destinationId ? spot : null;
      const dest = standalone ? undefined : (selectedDestRef.current ?? spotDestination(spot));
      if (dest) {
        if (isZoomedOutBeyond(latDeltaToZoom(getDestZoomDelta(dest)))) return false;
        fitDestinationDefaultView(dest, 'flyTo', 'topHalf');
        return true;
      }
      if (!standalone) return false;
      const cam = destDefaultCamera(standaloneSpotArea(standalone), 'topHalf');
      if (isZoomedOutBeyond(cam.zoom)) return false;
      afterSheetSlideIn(() => {
        beginProgrammaticCameraMove(500);
        setCameraShortest({ centerCoordinate: [cam.lng, cam.lat], zoomLevel: cam.zoom, animationDuration: 500, animationMode: 'easeTo' });
      });
      return true;
    }
    const dest = selectedDestRef.current;
    if (dest) {
      if (isZoomedOutBeyond(latDeltaToZoom(getDestZoomDelta(dest)) * 0.5)) return false;
      fitDestinationDefaultView(dest, 'flyTo', 'full', 600, 0.5);
      return true;
    }
    const cluster = selectedCountryRef.current;
    if (!cluster) return false;
    const mapViewH = mapViewHRef.current || (H - BOTTOM_TAB_H);
    const cached = countryCamCacheRef.current[`${cluster.countryCode}:topHalf`];
    const hasCached = !!cached && cached.mapH === mapViewH;
    if (isZoomedOutBeyond(hasCached ? cached.zoom / 2 : latDeltaToZoom(WORLD_HOME_LATDELTA))) return false;
    if (hasCached) {
      afterSheetSlideIn(() => {
        beginProgrammaticCameraMove(600);
        setCameraShortest({ centerCoordinate: [cached.lng, cached.lat], zoomLevel: cached.zoom / 2, animationDuration: 600, animationMode: 'easeTo' });
      });
    } else {
      animateCamera({ latitude: 20, longitude: regionRef.current.longitude, latitudeDelta: WORLD_HOME_LATDELTA, longitudeDelta: WORLD_HOME_LATDELTA }, 600);
    }
    return true;
  }, [isZoomedOutBeyond, fitDestinationDefaultView, destDefaultCamera, afterSheetSlideIn, beginProgrammaticCameraMove, animateCamera]);
  const handleCloseToMap = useCallback(() => {
    if (pressBlocked()) return;
    if (sheetExitingRef.current) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    fadeCrumbForClose();
    const close = selectedSpot ? handleCloseSpotToDestinationView
      : selectedDest ? handleCloseDestinationToCountryView
      : handleCloseCountry;
    // Where every X close lands: nothing selected. The pins plan for that from the tap (navTargetRef, at the target zoom
    // below), so they reach their final state while the sheet slides off and the camera moves, and nothing re-plans
    // when the close lands.
    const from: NavSel = { country: selectedCountryRef.current?.countryCode ?? null, dest: selectedDestRef.current?.id ?? null, spot: selectedSpotRef.current?.id ?? null };
    navTargetRef.current = { from, to: { country: null, dest: null, spot: null }, country: null, dest: null };
    if (!selectedSpot && !selectedDest) setHighlightClosingFor(selectedCountryRef.current);
    // The close runs when the sheet's slide has finished (its animation callback, not a timer). Should anything else have
    // been selected meanwhile, it is a stale close: it must not close the new selection.
    const stillFrom = () => sameNavSel(from, {
      country: selectedCountryRef.current?.countryCode ?? null, dest: selectedDestRef.current?.id ?? null, spot: selectedSpotRef.current?.id ?? null,
    });
    const target = xCloseTargetZoom();
    if (target === null) {
      setHeldSelTick(t => t + 1);
      closeWithSheetExit(() => { if (stillFrom()) close(); });
      return;
    }
    // The pins switch to the target view at the tap (planned with the selection kept until the close lands; see
    // beginBackPlan), and the camera starts now, alongside the sheet's slide, rather than after it: waiting for the slide
    // and then for the close's render held the zoom-out back by 180 ms plus that render.
    beginBackPlan(target, SHEET_EXIT_MS + 1500);
    xClosePendingRef.current = true;
    setTimeout(() => { xClosePendingRef.current = false; }, SHEET_EXIT_MS + 1500);   // safety net, should the close never run
    const cameraStarted = startXCloseCamera();
    const run = () => { xClosePendingRef.current = false; if (stillFrom()) close({ cameraStarted }); };
    // From full-screen there is no slide: the close runs after the plan's own render.
    closeWithSheetExit(sheetSnapStateRef.current === 'full' ? () => { afterCommitRef.current = run; } : run);
  }, [selectedSpot, selectedDest, handleCloseSpotToDestinationView, handleCloseDestinationToCountryView, handleCloseCountry, closeWithSheetExit, xCloseTargetZoom, beginBackPlan, startXCloseCamera, fadeCrumbForClose]);

  // Back pill, while the country/destination sheet is full-screen: instead of navigating up
  // a level, just collapse the currently open sheet to its bottom-screen carousel view.
  const handlePillCollapse = useCallback(() => {
    setCollapseSheetSignal(c => c + 1);
  }, []);

  // Builds the same CountryCluster shape handleCountryPress uses, for a given country —
  // shared by the destination/spot branches below so selectedCountry always reflects the
  // result's actual parent country before its pins/highlight are rendered.
  const buildCountryCluster = useCallback((country: string, countryCode: string): CountryCluster => {
    const dests = DESTINATIONS.filter(d => d.countryCode === countryCode);
    const center = getCountryCenter(countryCode);
    return {
      country,
      countryCode,
      latitude:     center?.latitude  ?? dests[0]?.coordinates.latitude  ?? 0,
      longitude:    center?.longitude ?? dests[0]?.coordinates.longitude ?? 0,
      count:        dests.length,
      minRank:      dests.length > 0 ? Math.min(...dests.map(d => d.rank)) : 1,
      visitedCount: dests.filter(d => visitIndex.isDestVisited(d.id)).length,
    };
  }, [savedDestinations, visitIndex]);

  const handleSearchSelect = useCallback((item: SearchResult) => {
    addRecentSearch(toRecentSearch(item));
    setSearchQuery('');
    setSearchFocused(false);
    // clear() as well as the state reset: the native field's own text can otherwise linger (or
    // be re-reported through onChangeText) when it's blurred in the same tick it's emptied.
    searchInputRef.current?.clear();
    searchInputRef.current?.blur();
    // Search is a lateral jump from wherever the user was — a destination/spot picked this
    // way has no country/destination sheet to climb back up into, so its own X pill zooms
    // out to the parent's default view instead, same as a map-tapped lateral entry.

    if (item.type === 'country') {
      prevCountryRef.current = selectedCountry;
      handleCountryPress(buildCountryCluster(item.country, item.countryCode));
    } else if (item.type === 'destination') {
      // handleMarkerPress (unlike handleCountryPress) never sets selectedCountry — it
      // relies on the country already being selected, which is only true for a real pin
      // tap (destination pins only show once their country is selected). Search can jump
      // straight to a destination from the world view, so without this, selectedCountry
      // stays stale/null and the country-scoped destination-pin-eligibility and boundary-
      // highlight logic elsewhere in this file ends up keyed to the wrong (or no) country.
      const cluster = buildCountryCluster(item.destination.country, item.destination.countryCode);
      selectedCountryRef.current = cluster;
      setSelectedCountry(cluster);
      handleMarkerPress(item.destination);
      // Override the origin handleMarkerPress just computed ('country', since the cluster
      // ref was set above) — this was a search jump, and back should restore the pre-jump
      // view captured at the top of this handler.
      setDestOrigin('search');
    } else {
      // Spot: same reasoning as the destination branch above — handleSpotPress never sets
      // selectedCountry either.
      const dest = spotDestination(item.spot);
      if (dest) {
        const cluster = buildCountryCluster(dest.country, dest.countryCode);
        selectedCountryRef.current = cluster;
        setSelectedCountry(cluster);
      } else {
        // A standalone spot has no destination or country sheet to climb back into: drop whatever was selected so the
        // jump is clean and closing it returns to its own area, not the previous selection.
        selectedDestRef.current = null;
        setSelectedDest(null);
        selectedCountryRef.current = null;
        setSelectedCountry(null);
      }
      prevRegionRef.current = region;
      handleSpotPress(item.spot);
      setSpotOrigin('search');
    }
  }, [handleCountryPress, handleMarkerPress, handleSpotPress, region, selectedCountry, savedDestinations, buildCountryCluster, addRecentSearch]);

  // Tapping a destination card in the Explore feed (ExploreSheet/DiscoverScreen). Deliberately
  // does NOT set selectedCountry the way handleSearchSelect's destination branch does — that
  // was only ever there to keep country-scoped pin-eligibility logic elsewhere in this file
  // fed a real country instead of null, and every one of those call sites already falls back
  // to selectedDest's own country/countryCode when selectedCountry is unset (see eligibleDests
  // etc.). Setting it also used to draw the country boundary highlight, which read as "picking a
  // destination selected its whole country" for what's really just a direct jump to one place
  // (the highlight is now hidden whenever a destination is selected anyway). Leaving it unset
  // keeps the pin-eligibility behavior without that. selectedCountryRef.current is
  // already null here regardless (ExploreSheet only mounts while nothing is selected), so
  // handleMarkerPress's own provenance check naturally resolves to 'map'; overriding to
  // 'search' below (same as the actual search flow) is what makes back restore this exact
  // view instead of climbing a hierarchy never descended.
  const handleExploreSelect = useCallback((dest: Destination) => {
    handleMarkerPress(dest);
    setDestOrigin('search');
  }, [handleMarkerPress]);

  // The Explore sheet's props are all STABLE on purpose. MapScreen re-renders every ~50ms while the
  // camera moves, and the sheet (with its ~50 photo cards) re-rendering each time was real JS
  // work competing with the map's own pin updates — inline arrow props here defeated React.memo.
  const handleExploreSnapChange = useCallback((state: 'peek' | 'collapsed' | 'full') => {
    exploreSnapRef.current = state;
    handleSheetSnapStateChange(state);
  }, [handleSheetSnapStateChange]);
  const handleExploreMountSnap = useCallback((state: 'peek' | 'collapsed' | 'full') => {
    exploreSnapRef.current = state;
    // Record where the newly mounted sheet sits, WITHOUT the camera shift handleSheetSnapStateChange
    // applies to snap changes — a mount isn't the sheet moving. Left unrecorded, sheetSnapStateRef
    // kept whatever it held before (its 'collapsed' default at app start), so the first real report
    // — the sheet restored at peek after closing search — read as a collapsed→peek move and
    // shifted the map. It also kept later Explore swipes from shifting when they should have.
    setSheetSnapState(state);
  }, [setSheetSnapState]);
  const handleExploreSearchPress = useCallback(() => {
    // Opened from the sheet's own bar (which sits exactly where this one does, already
    // full-width): skip the width/fade animations so the hand-off is seamless.
    searchFromSheetRef.current = true;
    searchInputRef.current?.focus();
  }, []);

  // Fires continuously while the camera moves — update region live so markers
  // appear/fade during the gesture rather than only after it settles.
  const cameraTrailTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cameraArriveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleCameraChanged = useCallback((state: {
    properties: {
      center: [number, number];
      bounds: { ne: [number, number]; sw: [number, number] };
      zoom: number;
    };
    gestures?: { isGestureActive: boolean };
  }) => {
    const { center, bounds } = state.properties;
    camCenterLngRef.current = center[0];
    pumpTimeouts();   // timers wait during a pinch: see pumpedTimeout
    const isGestureActive = state.gestures?.isGestureActive ?? false;
    // A close's zoom-out is most of the way there, or the user took over the camera: bring the held-back sheet in now. It
    // waited for the last 0.05 of the zoom, which the easing makes the slowest part: the map then sat with no sheet for
    // about a third of a second after the spot sheet had gone. The sheet's mount is light enough now to share the end of it.
    const holdZ = sheetAfterCameraZoomRef.current;
    if (holdZ !== null && (state.properties.zoom <= holdZ + SHEET_HOLD_RELEASE_ZOOM || isGestureActive)) releaseSheetsAfterCamera();

    // The user just started panning/pinching the map — drop whichever destination/spot
    // sheet is open down to its "peek" state (if it isn't already), so it gets out of the
    // way while still showing what's selected via the thin hero-image strip.
    if (isGestureActive && !wasMapGestureActiveRef.current && sheetSnapStateRef.current !== 'peek'
        && !suppressPeekPushRef.current) {
      if (sheetKindRef.current) peekSheetSV.value = peekSheetSV.value + 1;
      else setPeekSheetSignal(c => c + 1);   // the Explore sheet (collapses from half-screen)
      // This peek is a side effect of the user's own map gesture, NOT them dragging the
      // sheet — so the framing sync in handleSheetSnapStateChange must sit it out, or it
      // would fly the camera back to the country's default view mid-pan.
      suppressFrameSyncRef.current = true;
      if (suppressFrameSyncTimerRef.current) clearTimeout(suppressFrameSyncTimerRef.current);
      suppressFrameSyncTimerRef.current = setTimeout(() => {
        suppressFrameSyncRef.current = false;
        suppressFrameSyncTimerRef.current = null;
      }, 700);
    }
    // Rising-edge check — minimize the layers pill if it's expanded, so it doesn't sit
    // open over the map while the user navigates.
    if (isGestureActive && !wasMapGestureActiveRef.current) {
      releaseHeldSelection();   // the user took over the camera: don't keep planning around the closed selection
      endDestTapPlan();
      endZoomInTier();
      endSpotFlight();
      releaseSpotCloseTarget();
      if (showMapMenuRef.current) { showMapMenuRef.current = false; setShowMapMenu(false); }
      // The user grabbed the map while a destination's initial fly-to was still in flight —
      // mark it so the next onMapIdle (which will reflect wherever THEIR gesture ends, not
      // the destination's real home) doesn't get captured as destHomeRegion.
      if (suppressDestReturnPromptRef.current) destFlightInterruptedRef.current = true;
      // And end the return arrow's suppression now: it only exists to hide the arrow while one
      // of OUR camera moves heads home, and the camera is the user's from here. Left running, a
      // quick pan/zoom right after selecting a destination (or swiping the spot carousel) was
      // never evaluated — the arrow stayed hidden until some later camera move.
      if (suppressDestReturnPromptRef.current) {
        suppressDestReturnPromptRef.current = false;
        if (suppressDestReturnPromptTimerRef.current) {
          clearTimeout(suppressDestReturnPromptTimerRef.current);
          suppressDestReturnPromptTimerRef.current = null;
        }
      }
      // A pan that begins before the map idle has recorded the country's home view (see handleMapIdle): the home is where
      // the camera rested when the pan began. The idle waits for every tile and photo of the view to load, often longer
      // than the user waits after landing (a return tap's especially, which clears the home), and the idle after the pan
      // then recorded the panned-to view as home: the return arrow never showed. Not mid-way through the app's own move.
      const homePending = countryCacheArmRef.current !== null && Date.now() < countryCacheArmRef.current.at;
      if (selectedCountryRef.current && !selectedDestRef.current && !selectedSpotRef.current && !countryHomeRegionRef.current
          && !homePending && !programmaticCameraMoveRef.current) {
        const home: Region = {
          latitude: center[1], longitude: center[0],
          latitudeDelta: Math.abs(bounds.ne[1] - bounds.sw[1]), longitudeDelta: Math.abs(bounds.ne[0] - bounds.sw[0]),
        };
        countryHomeRegionRef.current = home;
        setCountryHomeRegion(home);
      }
      // Likewise for a country fit still in flight — the user owns the camera now, so drop the pending capture
      // rather than have the idle after THEIR pan recorded as the country's default camera.
      countryCacheArmRef.current = null;
    }
    if (isGestureActive) {
      // Throttled off a plain ref: READING a shared value's .value on the JS thread waits on the UI
      // runtime, which is busy with the gesture itself — doing that on every camera event would
      // stall this handler.
      const t = Date.now();
      if (t - mapGestureStampRef.current > 100) {
        mapGestureStampRef.current = t;
        mapGestureAtSV.value = t;
      }
    }
    wasMapGestureActiveRef.current = isGestureActive;
    if (isGestureActive) mapMovedThisTouchRef.current = true;
    // The user has taken the camera over from any in-flight programmatic move, so it's theirs
    // again — drop the flag now rather than waiting out that animation's timer, so the
    // south-limit glide-back below still fires the moment they release.
    if (isGestureActive && programmaticCameraMoveRef.current) {
      programmaticCameraMoveRef.current = false;
      if (programmaticCameraMoveTimerRef.current) {
        clearTimeout(programmaticCameraMoveTimerRef.current);
        programmaticCameraMoveTimerRef.current = null;
      }
    }

    // South-limit glide-back: only when the user has dragged the map's CENTRE past SOUTH_LIMIT, i.e. into Antarctica —
    // on release the centre eases back to the limit. Anything else settles exactly where the user leaves it. (It used to
    // fire whenever the view's south EDGE passed the limit, read from the reported bounds, so zooming in or out around
    // New Zealand, whose globe view shows Antarctica at the bottom, nudged the camera north after every release.)
    // isGestureActive:false alone doesn't mean "the user just released" — our own animations report it too — so skip
    // while one of those is in flight (programmaticCameraMoveRef).
    const SOUTH_LIMIT = -60;
    if (!selectedCountryRef.current && !isGestureActive && !southCorrectingRef.current
        && !programmaticCameraMoveRef.current && center[1] < SOUTH_LIMIT) {
      southCorrectingRef.current = true;
      const targetCenterLat = SOUTH_LIMIT;
      setCameraShortest({
        centerCoordinate: [center[0], targetCenterLat],
        animationDuration: 300,
        animationMode: 'easeTo',
      });
      if (southCorrectingTimerRef.current) clearTimeout(southCorrectingTimerRef.current);
      southCorrectingTimerRef.current = setTimeout(() => { southCorrectingRef.current = false; }, 320);
      return;
    }

    const latDelta = Math.abs(bounds.ne[1] - bounds.sw[1]);
    const lngDelta = Math.abs(bounds.ne[0] - bounds.sw[0]);
    const lat = center[1];
    const lng = center[0];

    // Trigger prompt animations imperatively on every camera frame so they respond
    // during gestures. Reanimated shared values run the animation on the UI thread.
    const animatePrompt = (
      shouldShow: boolean,
      visibleRef: React.MutableRefObject<boolean>,
      progress: Reanimated.SharedValue<number>,
    ) => {
      if (shouldShow === visibleRef.current || crumbFrozenRef.current) return;
      visibleRef.current = shouldShow;
      progress.value = withTiming(shouldShow ? 1 : 0, { duration: shouldShow ? 250 : 200 });
    };

    const ch = countryHomeRegionRef.current;
    if (selectedCountryRef.current && !selectedDestRef.current && ch) {
      const zoomedOut  = latDelta > ch.latitudeDelta * 1.6;
      const pannedAway = Math.abs(lat - ch.latitude)  > ch.latitudeDelta  * 0.45 ||
                         Math.abs(lng - ch.longitude) > ch.longitudeDelta * 0.45;
      animatePrompt(zoomedOut || pannedAway, returnPromptVisibleRef, returnPromptProgress);
    } else {
      animatePrompt(false, returnPromptVisibleRef, returnPromptProgress);
    }

    // This is the PRIMARY path driving the arrow — it fires on every raw native
    // camera-changed event (unthrottled, straight from the animation), well before the
    // throttled `region` state (and the showDestReturnPrompt memo that reads it) ever
    // updates. destHomeRegionRef is now set synchronously at tap-time (see
    // handleMarkerPress), so without this same suppression check, the very first
    // camera-changed frame of the fly-to — reporting a live position still near the OLD
    // camera, nowhere near the brand-new destHomeRegionRef target yet — read as
    // "zoomed out"/"panned away" and fired the arrow on immediately. Gating
    // showDestReturnPrompt alone (the fallback effect below) wasn't enough, since this
    // block runs first and independently writes to the same shared value.
    const dh = destHomeRegionRef.current;
    // NOT gated on selectedSpotRef — see showDestReturnPrompt's own comment: a genuine user
    // pan away from the destination should still offer the way back even with a spot open.
    // suppressDestReturnPromptRef (set by handleActiveSpotChange for the duration of its own
    // camera move) is what actually protects this unthrottled path — which runs on every raw
    // camera-changed event, well before the throttled `region` state the memo reads catches up
    // — from misreading the spot carousel's own per-spot fitSpotView reframing as a user pan.
    if (selectedDestRef.current && dh && !suppressDestReturnPromptRef.current) {
      const zoomedOut  = state.properties.zoom < destHomeZoomRef.current - DEST_ZOOMED_OUT_LEVELS;
      // The same rule as showDestReturnPrompt (destPannedAway): this path used to lack its "open spot still on screen"
      // exception, and since it runs on every camera frame it showed the arrow over a spot near the destination's edge.
      const pannedAway = destPannedAway(lat, lng, latDelta, lngDelta, dh, selectedSpotRef.current);
      animatePrompt(zoomedOut || pannedAway, destReturnPromptVisibleRef, destReturnPromptProgress);
    } else {
      animatePrompt(false, destReturnPromptVisibleRef, destReturnPromptProgress);
    }

    // Throttle the region-state updates — tightened from the original 24ms (~40fps) to 3ms.
    // 3ms is below any real display's frame interval (even 120Hz is ~8.3ms/frame), so this no
    // longer meaningfully throttles at all — in practice every camera-changed event Mapbox
    // actually fires gets through, capped only by however often the native side emits them.
    // Everything that decides which pins/pills are even in the plan (visibleSpots,
    // destPinPlan, activeStampTier's culling) is derived from this React state, one commit
    // behind the actual gesture — during a fast pinch that lag is what made pin fades start
    // late even though the fade animation itself (FadePin's own fixed-duration timing) was
    // unchanged. Tighter throttling doesn't touch that duration, only how promptly the
    // decision to start it can react. The batched update below (a single render for both
    // region and zoom) is what makes going this tight safe rather than doubling render cost —
    // if this ever shows up as jank on lower-end devices, that batching is the first place to
    // look before backing the number off again.
    const now = Date.now();
    // A sheet being dragged or settling: the camera's position reaches React once it has come to rest (see sheetMotion.ts).
    if (!isGestureActive && sheetInMotion()) regionHoldUntilRef.current = Math.max(regionHoldUntilRef.current, now + 250);
    if (!isGestureActive && now < regionHoldUntilRef.current) {
      if (regionHoldFlushRef.current) clearTimeout(regionHoldFlushRef.current);
      regionHoldFlushRef.current = setTimeout(() => {
        regionHoldFlushRef.current = null;
        unstable_batchedUpdates(() => {
          setRegion({ latitude: lat, longitude: lng, latitudeDelta: latDelta, longitudeDelta: lngDelta });
          setCamZoom(state.properties.zoom);
        });
      }, regionHoldUntilRef.current - now + 80);
      camZoomRef.current = state.properties.zoom;
      return;
    }
    // The hold is over and this event is newer than the one its flush would apply: drop the flush. Left to fire, it set
    // the region and zoom back to the last held frame after the live updates had moved on, so a fly-in's zoom went
    // 6 → 8.4 → 6 → 8.4 in React: a tapped destination's spot pins appeared, vanished and came back, and a country's
    // neighbouring pills faded out and in again.
    if (regionHoldFlushRef.current) { clearTimeout(regionHoldFlushRef.current); regionHoldFlushRef.current = null; }
    // A planned zoom-out (a back or X close: planZoomTargetRef holds its target, and every pin is already planned for it)
    // has ARRIVED once no camera event has come for 150 ms (a native camera animation reports every frame until it ends,
    // fly-to arcs included). Release the plan then, as onMapIdle does, instead of waiting for idle, which only fires once
    // every new tile has loaded, often a second or more after the camera stopped. Not conditioned on reaching the planned
    // zoom: the first back to a country plans at an estimate (no cached camera for it yet; at country scale the globe
    // projection fits differently from the flat-map estimate), so the camera lands off it and the release then waited for
    // idle, the photo pins switching to small pins a second after the zoom-out ended.
    if (!isGestureActive && planZoomTargetRef.current !== null) {
      const target = planZoomTargetRef.current;
      if (cameraArriveTimerRef.current) clearTimeout(cameraArriveTimerRef.current);
      cameraArriveTimerRef.current = setTimeout(() => {
        cameraArriveTimerRef.current = null;
        if (planZoomTargetRef.current !== target) return;
        if (!planHoldRef.current) { releaseHeldSelection(); releaseSpotCloseTarget(); return; }
        // Landed: keep the plan (planLandedRef) and drop its safety timer, which would otherwise re-plan a few seconds later.
        planLandedRef.current = { country: selectedCountryRef.current?.countryCode ?? null, dest: selectedDestRef.current?.id ?? null, spot: selectedSpotRef.current?.id ?? null };
        if (planZoomTimerRef.current) { clearTimeout(planZoomTimerRef.current); planZoomTimerRef.current = null; }
      }, 150);
    }
    // During that planned zoom-out the per-frame region update re-renders the whole screen without changing the pin
    // plan (it reads the target). With a few thousand spots each such render costs tens of milliseconds of JS work, which
    // stuttered the X zoom-out, so it updates every 120 ms there, with a trailing update so the final position always
    // lands. Gestures and every other camera move keep the per-frame update.
    const gap = !isGestureActive && planZoomTargetRef.current !== null ? 120 : 3;
    if (now - lastCameraTimeRef.current < gap) {
      camZoomRef.current = state.properties.zoom;
      if (gap > 3) {
        if (cameraTrailTimerRef.current) clearTimeout(cameraTrailTimerRef.current);
        cameraTrailTimerRef.current = setTimeout(() => {
          cameraTrailTimerRef.current = null;
          lastCameraTimeRef.current = Date.now();
          unstable_batchedUpdates(() => {
            setRegion({ latitude: lat, longitude: lng, latitudeDelta: latDelta, longitudeDelta: lngDelta });
            setCamZoom(state.properties.zoom);
          });
        }, gap - (now - lastCameraTimeRef.current));
      }
      return;
    }
    if (cameraTrailTimerRef.current) { clearTimeout(cameraTrailTimerRef.current); cameraTrailTimerRef.current = null; }
    lastCameraTimeRef.current = now;

    // One batched update: the region and the zoom always change together, and applying them separately renders the
    // whole (large) screen twice per camera frame — which is what made pins react late on a fast pinch.
    unstable_batchedUpdates(() => {
      setRegion({
        latitude:       lat,
        longitude:      lng,
        latitudeDelta:  latDelta,
        longitudeDelta: lngDelta,
      });
      setCamZoom(state.properties.zoom);
      // Smoothed zoom velocity (levels/sec) from successive events -> predicted outward travel over the render lag.
      const prev = zoomSampleRef.current, z = state.properties.zoom;
      let v = 0;
      if (prev && now > prev.t) v = 0.5 * prev.v + 0.5 * ((z - prev.z) / ((now - prev.t) / 1000));
      zoomSampleRef.current = { z, t: now, v };
      setZoomOutLead(Math.max(0, Math.min(PLAN_LEAD_MAX_ZOOM, -v * PLAN_LAG_SEC)));
      if (zoomLeadTimerRef.current) clearTimeout(zoomLeadTimerRef.current);
      zoomLeadTimerRef.current = setTimeout(() => { zoomLeadTimerRef.current = null; zoomSampleRef.current = null; setZoomOutLead(0); }, 120);
    });
    camZoomRef.current = state.properties.zoom;
  }, [returnPromptProgress, destReturnPromptProgress, mapGestureAtSV, releaseHeldSelection, releaseSheetsAfterCamera, releaseSpotCloseTarget, endDestTapPlan]);

  const handleMapIdle = useCallback((state: {
    properties: {
      center: [number, number];
      bounds: { ne: [number, number]; sw: [number, number] };
      zoom: number;
    };
  }) => {
    // Once the camera is fully settled, no more onCameraChanged events fire until the next
    // gesture — if the last one before idle happened to report isGestureActive:true (e.g.
    // during momentum), wasMapGestureActiveRef would otherwise stay stuck at true forever,
    // and the *next* pan's true would never register as a fresh rising edge (only the very
    // first pan of the whole session ever would). Reset it here so every pan is detected.
    wasMapGestureActiveRef.current = false;
    if (regionHoldFlushRef.current) { clearTimeout(regionHoldFlushRef.current); regionHoldFlushRef.current = null; }
    releaseSheetsAfterCamera();
    // The new pin data is drawn: a camera move waiting for it starts (see runCameraAfterPins). This idle comes before that
    // move, so it ends none of the plans made for it: ending a back tap's plan here (releaseSpotCloseTarget, below) left
    // "← Country"'s zoom-out to the live zoom, its photo pins fading in and out tier by tier on the way out and the last
    // ones arriving after it had landed.
    const movePending = !!cameraAfterPinsRef.current;
    if (cameraAfterPinsRef.current && Date.now() - cameraAfterPinsRef.current.since >= CAMERA_AFTER_PINS_MIN_MS) fireCameraAfterPins();
    if (!movePending && zoomInTierRef.current && Date.now() - zoomInTierRef.current.since > ZOOM_IN_TIER_MIN_MS) endZoomInTier();
    // A destination tap's flight has landed (not an idle from before it got going): the live zoom takes over.
    if (destTapPlanRef.current && state.properties.zoom >= destTapPlanRef.current.target - ZOOM_EPSILON) endDestTapPlan();
    if (spotFlightDestIdRef.current && isPastDestDefaultZoom(spotFlightDestIdRef.current, state.properties.zoom)) endSpotFlight();
    // A close's zoom-out has settled: let the pin/pill planning drop the old selection. Not a landed plan, which stands
    // until the user's next move (see planLandedRef).
    if (!planLandedRef.current && !movePending) {
      releaseHeldSelection();
      releaseSpotCloseTarget();
    }
    setMapIdleTick(t => t + 1);   // a return arrow held back during the gesture can now open (see mapIdleTick)
    const { center, bounds } = state.properties;
    const newRegion: Region = {
      latitude:      center[1],
      longitude:     center[0],
      latitudeDelta: Math.abs(bounds.ne[1] - bounds.sw[1]),
      longitudeDelta: Math.abs(bounds.ne[0] - bounds.sw[0]),
    };
    // South-limit correction now lives in handleCameraChanged, keyed off gesture-release
    // instead of idle — by the time onMapIdle fires here, the glide-back has already
    // finished and the region below is normally already back within bounds.

    setRegion(newRegion);
    setCamZoom(state.properties.zoom);
    zoomSampleRef.current = null;
    setZoomOutLead(0);
    camZoomRef.current = state.properties.zoom;

    // Captures the camera a country fit landed on, so later visits can go straight there (see
    // fitCountryDefaultView). Only accepted once the fit's duration has elapsed, and only while that country
    // is still the selection, so an idle that actually reflects a user pan or a newer navigation never
    // poisons the cache.
    const arm = countryCacheArmRef.current;
    if (arm && Date.now() >= arm.at && selectedCountryRef.current?.countryCode === arm.code
        && !selectedDestRef.current && !selectedSpotRef.current) {
      countryCacheArmRef.current = null;
      countryCamCacheRef.current[arm.key] = {
        lng: center[0], lat: center[1], zoom: state.properties.zoom,
        mapH: mapViewHRef.current || (H - BOTTOM_TAB_H),
      };
    }

    // Captures the REAL settled camera bounds as destHomeRegion — see handleMarkerPress's
    // own comment for why this is observed rather than synthesized. Only accepted when this
    // idle plausibly reflects the destination's OWN fly-to settling naturally: not yet
    // captured, not a wide country-view idle, and — critically — the user didn't grab the
    // map before it landed (destFlightInterruptedRef), which would make this idle reflect
    // their gesture's end position instead of the destination's real home.
    if (selectedDestRef.current && !destHomeRegionRef.current && newRegion.latitudeDelta < 2
        && !destFlightInterruptedRef.current) {
      destHomeRegionRef.current = newRegion;
      destHomeZoomRef.current = state.properties.zoom;
      setDestHomeRegion(newRegion);
      // Belt-and-suspenders: force arrow hidden immediately when home is captured.
      destReturnPromptProgress.value = 0; destReturnPromptVisibleRef.current = false;
      suppressDestReturnPromptRef.current = false;
      if (suppressDestReturnPromptTimerRef.current) {
        clearTimeout(suppressDestReturnPromptTimerRef.current);
        suppressDestReturnPromptTimerRef.current = null;
      }
    }

    // Capture the settled camera position as the "home" for the current country view.
    //
    // Not while a country fit is still in flight (its capture is armed but not yet due), so this can't
    // record a home the camera is still travelling toward — home must be the resting position, or the
    // breadcrumb's return arrow measures pan-away against a point the camera never rested on. The fit's own
    // completion fires another idle, which captures the real resting position.
    //
    // Deliberately NOT gated on mapState === 'world' (unlike the lastWorldRegionRef capture
    // below) — collapsing the country sheet from full-screen sets mapState to 'context' (see
    // handleCloseSheet) and nothing ever moves it back to 'world' while the country stays
    // selected with no destination drilled into, so gating this on it too meant home never
    // got (re-)captured for the rest of that country session — anything panned/zoomed away
    // afterward never showed the return arrow at all, since the check below reads it from
    // countryHomeRegionRef and just no-ops while that's still null. !selectedDest alone is
    // exactly what should scope this to "country selected, no destination" — plus no spot
    // either, since a standalone spot is selected without any destination.
    const capturePending = countryCacheArmRef.current !== null && Date.now() < countryCacheArmRef.current.at;
    if (selectedCountryRef.current && !selectedDest && !selectedSpotRef.current && !countryHomeRegionRef.current && !capturePending) {
      countryHomeRegionRef.current = newRegion;
      setCountryHomeRegion(newRegion);
    }

    if (mapState === 'world' && !selectedDest) {
      if (newRegion.latitudeDelta >= SPOT_THRESHOLD) {
        lastWorldRegionRef.current = newRegion;
      }
      return;
    }
  }, [mapState, selectedDest, savedDestinations, showBreadcrumb, releaseHeldSelection]);

  // Pre-rendered marker element arrays, memoized on their pan-invariant inputs. Building the
  // MarkerViews here (instead of inline in the JSX) means the SAME element instances — and
  // therefore the same `coordinate` array references — are reused across the frequent
  // re-renders a pan triggers via setRegion. Without this, each render created fresh
  // `coordinate={[lng, lat]}` literals, so every MarkerView saw a "changed" prop and
  // re-synced its native marker every frame, making closely-spaced pins flicker/fight.
  // These deps change only on zoom/selection, never on a pure pan.
  // Country codes with at least one visited destination — used both by the pill border
  // below and by the map boundary highlight further down. Derived from the full static
  // COUNTRY_GROUPS list, NOT from countryPills — countryPills drops a country's pill when
  // it collides with a higher-priority one at wide zoom (by design, so pills don't
  // overlap), but this highlight must stay independent of that.
  const visitedCountryCodeSet = visitIndex.visitedCountryCodes;

  // Exit-fade tracking: pills/photos dropped from the plan linger for PIN_EXIT_MS fading
  // out (see useExitingItems/FadePin) instead of vanishing on the next frame.
  const stableCountryPills = useStableList(countryPills, c => `${c.countryCode}:${c.visitedCount}`);
  const renderedCountryPills = useExitingItems(stableCountryPills, c => c.country);

  const countryPillMarkers = useMemo(() => renderedCountryPills.map(({ item: cluster, exiting }) => {
    // Not once its country's X has been tapped (highlightClosingFor): the glow goes with the tap, like the border highlight.
    const isSelectedPill = cluster.countryCode === effCountry?.countryCode && highlightClosingFor !== effCountry;
    // Plain border (no glow/shadow) on every OTHER visited country's pill, always — the
    // selected country keeps the full glow treatment instead, handled separately below so
    // the two states never compete on the same element. Checked against
    // visitedCountryCodeSet (the same source the map boundary highlight uses) rather than
    // cluster.visitedCount, which only counts destinations — a country visited through its own
    // trips alone has none.
    const isClusterVisited = visitedCountryCodeSet.has(cluster.countryCode);
    const isVisitedHighlighted = isClusterVisited && !isSelectedPill;
    // An unvisited country's pill has no border until it is selected; then it wears a light-gray wrap-around border
    // (a visited pill's is green), plus a white glow; a selected VISITED country's glow is green.
    const isUnvisitedPlain = !isClusterVisited && isSelectedPill;
    return (
      <MapboxGL.MarkerView
        key={cluster.country}
        coordinate={[cluster.longitude, cluster.latitude]}
        // Unconditional: the JS-side plan (countryPills, above) is the sole authority on which pills are shown and
        // already resolves every collision at the TRUE on-screen scale before a pill is ever placed. Leaving Mapbox's
        // own native collision pass on let it make a SECOND, uncoordinated overlap decision on the same markers —
        // whichever system updated first for a given camera frame won, for exactly one frame, which is what caused
        // pills to flash/disappear and reappear instead of cross-fading (see FadePin) when several pills' visibility
        // changed together (e.g. Belgium/Denmark/Czech Republic at once while zooming).
        allowOverlap
      >
        <FadePin exiting={exiting}>
          {/* The selected country's pill persists while zoomed out. A tap on it only re-frames the camera on the country's
              default view (handleResetToCountry, same as the breadcrumb) — it does NOT re-select it, so the sheet stays as
              it is. A pinch that ends over it is filtered out by pressBlocked (a pinch has two fingers). */}
          <Pressable
            disabled={exiting}
            onPressIn={() => { lastCountryPressRef.current = Date.now(); }}
            onPress={() => {
              if (pressBlocked()) return;
              // The selected country's own pill only re-frames the camera on the country's default view (same as the
              // breadcrumb) — it is not a re-selection, so the sheet stays as it is.
              if (isSelectedPill) { handleResetToCountry(); return; }
              prevCountryRef.current = selectedCountry; handleCountryPress(cluster);
            }}
          >
            <View style={styles.countryPill}>
              {/* Card first so circle (declared last) renders on top */}
              <View style={[
                styles.countryPillCard,
                isSelectedPill && (isClusterVisited ? styles.countryPillCardGlow : styles.countryPillCardGlowWhite),
                isVisitedHighlighted && styles.countryPillCardBorder,
                isUnvisitedPlain && styles.countryPillCardBorderGray,
              ]}>
                <Text style={styles.countryPillName} numberOfLines={1}>{cluster.country}</Text>
              </View>
              <View style={[
                styles.countryPillCircle,
                isSelectedPill && (isClusterVisited ? styles.countryPillCircleGlow : styles.countryPillCircleGlowWhite),
              ]}>
                <View style={styles.countryPillFlagClip}>
                  <FlagImage
                    code={cluster.countryCode}
                    style={styles.countryPillFlagImg}
                  />
                </View>
                {(isSelectedPill || isVisitedHighlighted || isUnvisitedPlain) && (
                  <>
                    {/* Left semicircle only (clipped to the flag's true outer-cap half) —
                        a full circular ring here would dip into the card's interior for
                        x>12, since the card's own corner curve only spans the left half;
                        past that point the border is flat, filled in by the two bars below.
                        These ring pieces are plain colored borders with no shadow, so
                        they're used for the plain "visited, not selected" case too, not just
                        isSelectedPill — only countryPillCardGlow/countryPillCircleGlow (the
                        shadow-based glow) is selected-only. Blue variants swap in only for
                        the selected-but-unvisited case (isVisitedHighlighted alone is
                        always a visited country, so it's always the green ones). */}
                    <View style={styles.countryPillFlagRingClip}>
                      <View style={isUnvisitedPlain ? styles.countryPillFlagRingCirclePlain : styles.countryPillFlagRingCircle} />
                    </View>
                    <View style={isUnvisitedPlain ? styles.countryPillFlagRingBarTopPlain : styles.countryPillFlagRingBarTop} />
                    <View style={isUnvisitedPlain ? styles.countryPillFlagRingBarBottomPlain : styles.countryPillFlagRingBarBottom} />
                  </>
                )}
                {cluster.visitedCount > 0 && (
                  <View style={styles.countryPillBadge}>
                    <Text style={styles.countryPillBadgeTxt}>{cluster.visitedCount}</Text>
                  </View>
                )}
              </View>
            </View>
          </Pressable>
        </FadePin>
      </MapboxGL.MarkerView>
    );
  }), [renderedCountryPills, selectedCountry, effCountry, handleCountryPress, handleResetToCountry, visitedCountryCodeSet, highlightClosingFor]);

  // Promoted photo destinations, excluding any destination the camera is currently inside
  // of at spot zoom (its spot pins represent it instead; zoomedIntoDestIds) — selected or
  // not. The selected destination is NOT separately excluded here: destPinPlan's own
  // isForced already puts it in photoIds unconditionally, so once the camera zooms back out
  // past zoomedIntoDestIds' range it naturally falls through to a normal photo pin, same as
  // any other destination — rather than the old blanket "selected ⇒ never a photo pin"
  // exclusion, which left it stuck as a plain stamp dot at every zoom past that range (there
  // was no path back to a photo pin once zoomedIntoDestIds no longer covered it).
  // The plan is recomputed on every camera frame (it is a function of continuous zoom) but its RESULT only changes at
  // threshold crossings. Downstream lists are keyed on this stable copy, so a frame that changes nothing costs nothing
  // beyond the plan itself — no new arrays, no marker-list rebuild, no extra renders — and a frame that does change
  // something reacts immediately instead of queueing behind a pile of no-op re-renders.
  const stablePhotoIds = useStableSet(destPinPlan.dataIds);
  const hiddenDestIdsRef = useRef(hiddenDestIds);
  hiddenDestIdsRef.current = hiddenDestIds;
  const promotedDests = useMemo(() => DESTINATIONS
    .filter(d => !hiddenDestIds.has(d.id) && stablePhotoIds.has(d.id))
    .sort((a, b) => b.rank - a.rank), // deterministic order
  [stablePhotoIds, hiddenDestIds]);
  destPhotoShownRef.current = id => promotedDests.some(d => d.id === id) && destGateOn(destPhotoPlan.fadeTier.get(id) ?? '', camZoom);
  // Destinations near their own default zoom (within HANDOFF_BAND levels, around the view): each is drawn on its own small
  // layer (destHandoff-<id>) instead of its tier layer, so that when the camera crosses its default view its photo pin
  // FADES out as its spot pins fade in (and back in on the way out), rather than being pulled from the layer's data at
  // once. It moves onto that layer while it is still fully shown, well before the crossing, so the move is invisible;
  // `past` (its spots have taken over) turns the layer's constant opacity to 0, which Mapbox animates.
  const handoffDests = useMemo(() => {
    const out: { dest: Destination; past: boolean }[] = [];
    const { latitude, longitude, latitudeDelta, longitudeDelta } = region;
    // A tapped destination comes first: taken in list order, the HANDOFF_MAX slots could fill with its neighbours before
    // it was reached, and it lost its layer mid-flight, its pin back on its tier layer at full opacity (Lorne, among the
    // destinations around Melbourne) until it was hidden.
    const tapped = destTapPlan ? DESTINATIONS.find(d => d.id === destTapPlan.destId) : undefined;
    for (const d of tapped ? [tapped, ...DESTINATIONS.filter(x => x !== tapped)] : DESTINATIONS) {
      const level = DEST_ZOOM_LEVEL_BY_ID[d.id];
      if (level === undefined || !stablePhotoIds.has(d.id)) continue;
      // A tapped destination flying in (destTapPlan) is on its handoff layer from the tap: the JS side sees the flight's
      // zoom only now and then, so it could reach the band and the handoff in the same render, and with no time on the layer
      // its pin was cut at once instead of fading.
      if (Math.abs(handoffZoom - level) > HANDOFF_BAND && destTapPlan?.destId !== d.id) continue;
      if (Math.abs(d.coordinates.latitude - latitude) > latitudeDelta * 1.5 || Math.abs(d.coordinates.longitude - longitude) > longitudeDelta * 1.5) continue;
      out.push({ dest: d, past: hiddenDestIds.has(d.id) });
      if (out.length >= HANDOFF_MAX) break;
    }
    return out;
  }, [stablePhotoIds, handoffZoom, hiddenDestIds, region, destTapPlan]);
  // Each handoff destination keeps one of HANDOFF_MAX fixed layers (destHandoff-0 … -5) for as long as it is in the band.
  // The layers are always mounted: adding or removing a map layer mid-zoom made Mapbox redo its whole symbol placement,
  // and every destination photo pin vanished for a frame.
  const handoffSlotRef = useRef<Map<string, number>>(new Map());
  // The opacity each slot's layer last committed (an empty slot keeps its last occupant's), and the destinations that
  // have joined their slot's layer. A destination only joins once its slot already rests in its state: zooming out from
  // inside Sydney, Sydney enters the band while still hidden, and a slot resting shown used to draw it at full opacity
  // and then fade it out, a flash. A slot that must change state first snaps to it while still empty (no fade, nothing
  // drawn), and the destination joins on the next render; until then it is drawn as usual (or not at all, if hidden).
  const handoffSlotOnRef = useRef<boolean[]>(Array(HANDOFF_MAX).fill(true));
  const handoffJoinedRef = useRef<Set<string>>(new Set());
  const [handoffTick, setHandoffTick] = useState(0);
  const handoffSig = handoffDests.map(h => `${h.dest.id}${h.past ? '-' : '+'}`).join(',');
  // When each slot's last destination left it. Mapbox applies a layer's style on the next frame but loads a source's new
  // data in the background, so a slot switched on just after a hidden destination left it still drew that destination for
  // a frame, at full opacity: zooming in past Coral Coast, its pin flashed once when another destination took its slot.
  // A slot that must change state is only handed out once its old occupant has had HANDOFF_SLOT_SETTLE_MS to leave the
  // data; a slot already resting in the wanted state changes nothing and can be reused at once.
  const handoffSlotFreedAtRef = useRef<number[]>(Array(HANDOFF_MAX).fill(0));
  const [handoffRetryTick, setHandoffRetryTick] = useState(0);
  const handoffRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (handoffRetryTimerRef.current) clearTimeout(handoffRetryTimerRef.current); }, []);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const stableHandoffDests = useMemo(() => {
    const slots = handoffSlotRef.current;
    const freedAt = handoffSlotFreedAtRef.current;
    const now = Date.now();
    const ids = new Set(handoffDests.map(h => h.dest.id));
    for (const [id, k] of [...slots]) if (!ids.has(id)) { slots.delete(id); freedAt[k] = now; }
    const used = new Set(slots.values());
    const out: { dest: Destination; past: boolean; slot: number }[] = [];
    let retryIn = 0;
    for (const h of handoffDests) {
      let k = slots.get(h.dest.id);
      if (k === undefined) {
        // Prefer a free slot already resting in this destination's state, so it can join at once.
        const want = !h.past;
        for (let i = 0; i < HANDOFF_MAX; i++) if (!used.has(i) && handoffSlotOnRef.current[i] === want) { k = i; break; }
        if (k === undefined) for (let i = 0; i < HANDOFF_MAX; i++) {
          if (used.has(i)) continue;
          const wait = freedAt[i] + HANDOFF_SLOT_SETTLE_MS - now;
          if (wait <= 0) { k = i; break; }
          retryIn = retryIn ? Math.min(retryIn, wait) : wait;
        }
        // No slot yet: it is drawn as usual until one is free (or not at all, if hidden).
        if (k === undefined) continue;
        slots.set(h.dest.id, k); used.add(k);
      }
      out.push({ ...h, slot: k });
    }
    if (retryIn && !handoffRetryTimerRef.current) {
      handoffRetryTimerRef.current = setTimeout(() => { handoffRetryTimerRef.current = null; setHandoffRetryTick(t => t + 1); }, retryIn);
    }
    return out;
  }, [handoffSig, handoffRetryTick]);
  // Each slot's state this render, and which destinations are on their slot's layer (see handoffSlotOnRef).
  // Each slot's last style, kept while it is empty: an empty slot used to switch to a plain shown style, and the destination
  // that had just left it (a tapped one, on its zoom fade) was still in Mapbox's data for a frame or two and drew at full
  // opacity. And when each slot last snapped to a new state: a destination joins only HANDOFF_SLOT_SETTLE_MS after it, as
  // Mapbox can load the new data before it applies the snap (Lorne's hidden pin, rejoining a slot just switched off once
  // the camera landed, showed at half opacity for two frames).
  const handoffSlotStyleRef = useRef<any[]>(Array(HANDOFF_MAX).fill(null));
  const handoffSlotSnapAtRef = useRef<number[]>(Array(HANDOFF_MAX).fill(0));
  const handoffSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (handoffSettleTimerRef.current) clearTimeout(handoffSettleTimerRef.current); }, []);
  const handoffNow = Date.now();
  let handoffSettleIn = 0;
  const handoffLayers = Array.from({ length: HANDOFF_MAX }, (_, k) => {
    const kept = handoffSlotStyleRef.current[k];
    const h = stableHandoffDests.find(x => x.slot === k);
    if (!h) return { h: undefined, tier: '', on: handoffSlotOnRef.current[k], snap: false, style: kept ?? destTierStyle('', handoffSlotOnRef.current[k]) };
    const tier = destPinPlan.fadeTier.get(h.dest.id) ?? '';
    const on = destTierOn(tier) && !h.past;
    if (!handoffJoinedRef.current.has(h.dest.id)) {
      if (handoffSlotOnRef.current[k] !== on) return { h: undefined, tier, on, snap: true, style: destTierStyle(tier, on, true) };
      const wait = handoffSlotSnapAtRef.current[k] + HANDOFF_SLOT_SETTLE_MS - handoffNow;
      if (wait > 0) {
        handoffSettleIn = handoffSettleIn ? Math.min(handoffSettleIn, wait) : wait;
        return { h: undefined, tier, on, snap: false, style: kept ?? destTierStyle(tier, on) };
      }
      handoffJoinedRef.current.add(h.dest.id);
    }
    const level = DEST_ZOOM_LEVEL_BY_ID[h.dest.id];
    const style = on && destTapPlan?.destId === h.dest.id && level !== undefined ? destTapFadeStyle(level) : destTierStyle(tier, on);
    return { h, tier, on, snap: false, style };
  });
  for (const id of [...handoffJoinedRef.current]) if (!stableHandoffDests.some(h => h.dest.id === id)) handoffJoinedRef.current.delete(id);
  const handoffWaiting = handoffLayers.some(l => l.snap);
  const joinedSig = handoffLayers.map(l => l.h ? `${l.h.dest.id}:${l.h.slot}` : '').join(',');
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const joinedHandoffDests = useMemo(() => handoffLayers.flatMap(l => l.h ? [l.h] : []), [joinedSig]);
  useEffect(() => {
    const now = Date.now();
    handoffLayers.forEach((l, k) => {
      if (l.snap) handoffSlotSnapAtRef.current[k] = now;
      handoffSlotOnRef.current[k] = l.on;
      handoffSlotStyleRef.current[k] = l.style;
    });
    if (handoffWaiting) setHandoffTick(t => t + 1);
    if (handoffSettleIn > 0 && !handoffSettleTimerRef.current) {
      handoffSettleTimerRef.current = setTimeout(() => { handoffSettleTimerRef.current = null; setHandoffTick(t => t + 1); }, handoffSettleIn);
    }
  });
  void handoffTick;
  // HANDOFF_FADE_MS: a destination's photo pin may leave through the slower handoff fade (see below).
  const renderedPhotoDests = useExitingItems(promotedDests, d => d.id, HANDOFF_FADE_MS);
  useEffect(() => {
    let cleared = false;
    for (const id of pendingRevealRef.current) {
      if (renderedPhotoDests.some(r => r.item.id === id && !r.exiting)) { pendingRevealRef.current.delete(id); cleared = true; }
    }
    if (cleared) setRevealTick(t => t + 1);
  }, [renderedPhotoDests]);

  const destPhotoMarkers = useMemo(() => NATIVE_DEST_PINS ? null : renderedPhotoDests
    .map(({ item: dest, exiting }) => {
      const isVisited  = visitIndex.isDestVisited(dest.id);
      const spotCount  = visitedSpotCountByDest[dest.id] ?? 0;
      const isSelectedDest = selectedDest?.id === dest.id;
      return (
        <MapboxGL.MarkerView
          key={dest.id}
          coordinate={[dest.coordinates.longitude, dest.coordinates.latitude]}
          // Unconditional (previously only the selected destination opted out): destPinPlan is the sole authority on
          // which destinations get a photo pin, and now resolves every collision at the TRUE on-screen scale (see its
          // own comment) before ever promoting one — so Mapbox's native collision pass was making a SECOND,
          // uncoordinated overlap decision on the same markers. Whichever system updated first for a given camera
          // frame won, for exactly one frame: that's what flashed a whole screen's worth of pins to dots and back
          // instead of the intended cross-fade (see FadePin) when the plan's own result changed.
          allowOverlap
        >
          {/* The handoff fade when this pin is swapping with its own spot pins: leaving because the
              camera reached its default view (hiddenDestIds), or returning because the camera just
              zoomed back out of it (pendingRevealRef). Ordinary plan changes keep the quick fade. */}
          <FadePin exiting={exiting} slow={exiting ? hiddenDestIds.has(dest.id) : pendingRevealRef.current.has(dest.id)}>
            {/* The selected destination's own pin persists while zooming out. Tapping it only re-frames the camera on the
                destination's default view (handleResetToDest, same as the breadcrumb) — it does NOT re-select it, so the
                sheet stays as it is. A pinch that ends over it is filtered out by pressBlocked (a pinch has two fingers). */}
            <Pressable disabled={exiting} onPress={() => { if (pressBlocked()) return; if (isSelectedDest) handleResetToDest(); else handleMarkerPress(dest); }}>
              <DestPin
                dest={dest} spotCount={spotCount}
                isVisited={isVisited}
                isSelected={isSelectedDest} pinState="photo" hideLabel={destPinPlan.labelHiddenIds.has(dest.id)}
              />
            </Pressable>
          </FadePin>
        </MapboxGL.MarkerView>
      );
    }),
  [renderedPhotoDests, selectedDest, savedDestinations, visitIndex, visitedSpotCountByDest, handleMarkerPress, handleResetToDest, hiddenDestIds, destPinPlan]);

  // Native destination photo pins: one point feature per eligible destination, pointing at that pin's style image.
  // Collisions (pin vs pin, name vs pin) and the fades are left to Mapbox — see NATIVE_DEST_PINS.
  // Pin images are grow-only: once registered, an image stays mounted, so a symbol never loses its image mid-fade.
  const destPinSpecsRef = useRef<Map<string, DestPinImageSpec>>(new Map());
  const destPinSpecListRef = useRef<DestPinImageSpec[]>([]);
  // When each destination got its photo pin, as a batch number: Mapbox resolves overlapping pins by symbolSortKey, and with
  // the plain priority a destination newly given a photo by the zoom won its neighbour's place, which then came back a
  // level later. Pins that got their photo earlier sort first, so a newcomer only shows once there is room for it; within
  // a batch the plan's priority decides, and the selected destination always comes first.
  const destPhotoSinceRef = useRef<{ seq: number; since: Map<string, number> }>({ seq: 0, since: new Map() });
  const nativeDestPins = useMemo(() => {
    if (!NATIVE_DEST_PINS) return null;
    // During a back or close plan (backPlan) a pin whose tier shows at the target is drawn by the ungated '' layer, so the
    // fly-to dipping below the tier's gate on its way out does not hide it. That used to be every tier layer's min zoom
    // switched to 0 for the plan and back afterwards: one main-thread Mapbox updateLayer per tier layer at both ends of
    // every close (see spotGatesOff for the same on the spot layers). A tier that is off at the target stays in its layer,
    // whose style hides it.
    // During the plan its pins don't depend on the tier layers at all: a pin that shows at the target is drawn by the
    // always-on '' layer, one that doesn't is given a tier no layer draws (DEST_TIER_UNDRAWN). So the pins are in their
    // final state from the plan's first render, and no layer style has to change for it.
    const planTier = (tier: string) => (!backPlan || !tier ? tier : destGateOn(tier, closeTarget!) ? '' : DEST_TIER_UNDRAWN);
    const book = destPhotoSinceRef.current;
    const live = new Set(promotedDests.map(d => d.id));
    for (const id of [...book.since.keys()]) if (!live.has(id)) book.since.delete(id);
    let fresh = false;
    for (const d of promotedDests) if (!book.since.has(d.id)) { if (!fresh) { book.seq += 1; fresh = true; } book.since.set(d.id, book.seq); }
    const destSortKey = (id: string) =>
      planDest?.id === id ? -1 : (book.since.get(id) ?? book.seq) * 100_000 + (destPhotoPlan.priority.get(id) ?? 9999);
    const specs = destPinSpecsRef.current;
    let added = false;
    const features: GeoJSON.Feature<GeoJSON.Point>[] = [];
    const handoffIds = new Set(joinedHandoffDests.map(h => h.dest.id));
    // A destination tapped as a dot has no photo pin (nor name) until its spot pins take over (see DestTapPlan's fromDot).
    const tapDot = destTapPlan?.fromDot && selectedDest?.id === destTapPlan.destId ? destTapPlan.destId : null;
    const drawn = [...promotedDests.filter(d => !handoffIds.has(d.id)), ...joinedHandoffDests.map(h => h.dest)].filter(d => d.id !== tapDot && d.id !== spotFlightHideId);
    for (const dest of drawn) {
      const visited = visitIndex.isDestVisited(dest.id);
      const badge = visited ? (visitedSpotCountByDest[dest.id] ?? 0) : 0;
      // No separate selected look: a new image name would remount the image and flash the placeholder disc.
      const selected = false;
      const img = destPinImageName(dest.id, visited, badge, selected);
      if (!specs.has(img)) { specs.set(img, { name: img, dest, visited, badge, selected }); added = true; }
      // The pin and its name are separate features, each in its own tier's layer (the name may show from a later zoom
      // than its pin; see destPhotoPlan), and both on the handoff layer while the destination is on one.
      const ho = handoffIds.has(dest.id) ? 1 : 0, hos = joinedHandoffDests.find(h => h.dest.id === dest.id)?.slot ?? -1;
      const coordinates = [dest.coordinates.longitude, dest.coordinates.latitude];
      features.push({
        type: 'Feature', id: dest.id, geometry: { type: 'Point', coordinates },
        properties: { id: dest.id, img, label: '', sort: destSortKey(dest.id), tier: planTier(destPhotoPlan.fadeTier.get(dest.id) ?? ''), ho, hos },
      });
      const nameTier = destPhotoPlan.nameTier.get(dest.id);
      if (nameTier !== undefined) features.push({
        type: 'Feature', id: `${dest.id}:name`, geometry: { type: 'Point', coordinates },
        properties: { id: dest.id, img: '', label: dest.name, sort: destSortKey(dest.id), tier: planTier(nameTier), ho, hos },
      });
    }
    // Register the pin image of every planned destination, hidden ones included (zoomed into, its spots showing): one that
    // registered only when it came back into the data, as a close zoomed out, appeared late, once its photo had loaded.
    for (const dest of DESTINATIONS) {
      if (!stablePhotoIds.has(dest.id)) continue;
      const visited = visitIndex.isDestVisited(dest.id);
      const badge = visited ? (visitedSpotCountByDest[dest.id] ?? 0) : 0;
      const img = destPinImageName(dest.id, visited, badge, false);
      if (!specs.has(img)) { specs.set(img, { name: img, dest, visited, badge, selected: false }); added = true; }
    }
    if (added) destPinSpecListRef.current = [...specs.values()];
    return { shape: { type: 'FeatureCollection' as const, features }, specs: destPinSpecListRef.current };
  }, [promotedDests, joinedHandoffDests, visitIndex, visitedSpotCountByDest, destPhotoPlan, planDest, stablePhotoIds, backPlan, closeTarget, destTapPlan, selectedDest, spotFlightHideId]);

  // Which spot pin a tap is on. The box the map searches (spotPins' hitbox) is generous so the small pins, about 11 pt wide,
  // are easy to hit, but its first feature was whatever is drawn on top, so a photo pin anywhere in the box won over the
  // small pin actually tapped. A photo pin now takes the tap only when it lands on its bubble; otherwise the nearest pin.
  // Both pins hang from their coordinate (icon anchor bottom), the bubble's centre a tail and a radius above it.
  const pickSpotPinAt = (features: GeoJSON.Feature[], lng: number, lat: number): string | undefined => {
    const world = 512 * Math.pow(2, camZoomRef.current);
    const tx = (lng + 180) / 360, ty = mercY(lat);
    let onPhoto: { id: string; d: number } | null = null, nearest: { id: string; d: number } | null = null;
    for (const f of features) {
      if (f.geometry?.type !== 'Point' || !f.properties?.id) continue;
      const [flng, flat] = f.geometry.coordinates;
      const photo = !!f.properties.img;
      const lift = photo ? SPOT_PHOTO_TAIL + SPOT_PHOTO_BUBBLE / 2 : SPOT_MINI_LIFT;
      const dx = ((flng + 180) / 360 - tx) * world, dy = (mercY(flat) - ty) * world - lift;
      const d = Math.hypot(dx, dy), id = String(f.properties.id);
      if (photo && d <= SPOT_PHOTO_BUBBLE / 2 + 2 && (!onPhoto || d < onPhoto.d)) onPhoto = { id, d };
      if (!nearest || d < nearest.d) nearest = { id, d };
    }
    return (onPhoto ?? nearest)?.id;
  };
  // Whether a spot pin feature is drawn at the live zoom: the selected spot always; a photo pin from its photo band's zoom
  // (`pb`), a small pin from its reveal band's (`rb`); 'a' is always, 'fade' a photo fading in (see spotBandLayers).
  const spotPinShows = (f: GeoJSON.Feature): boolean => {
    const pr = f.properties ?? {};
    if (pr.sel === 1) return true;
    const band = String((pr.img ? pr.pb : pr.rb) ?? 'a');
    return band === 'a' || band === 'fade' || camZoomRef.current >= Number(band) - ZOOM_EPSILON;
  };
  // Destination taps, from a photo pin or a dot. A dot only takes a tap while it shows: each fades out below its tier's zoom
  // (stampOpacityExpr) but stays in the data.
  // Tested at the WHOLE zoom level below the camera's, as Mapbox draws them: stampOpacityExpr reads both the zoom and each
  // dot's tier, and Mapbox works such an expression out per map tile, at the tile's whole zoom level, not at the camera's
  // exact zoom. At zoom 2.22 a tier whose threshold is 2.1 is still hidden (it shows from zoom 3), and tested against 2.22
  // its dots took taps while invisible: a tap by Sydney's dot at the world view opened Wollongong.
  const stampShown = (tier: number) => tier <= 5 && Math.floor(camZoomRef.current + ZOOM_EPSILON) >= stampFadeBaseZoom + STAMP_TIER_STEP * (Math.max(1, tier) - 1);
  const pressDest = (id: string) => {
    const dest = DESTINATIONS.find(d => d.id === id);
    if (dest && !pressBlocked()) { if (selectedDestRef.current?.id === dest.id) handleResetToDest(); else handleMarkerPress(dest); }
  };
  // A tap the photo pins took though only hidden ones were under it: the nearest shown dot within the dots' own tap reach
  // (half rnmapbox's default 44 pt box), by screen distance at the live zoom.
  const pressDotAt = (lng: number, lat: number) => {
    const world = 512 * Math.pow(2, camZoomRef.current);
    const tx = (lng + 180) / 360, ty = mercY(lat);
    let best: string | null = null, bestD = 22;
    for (const f of stampGeoJSONRef.current.features) {
      if (!stampShown(Number(f.properties?.tier ?? 99))) continue;
      const [flng, flat] = f.geometry.coordinates;
      const dx = ((flng + 180) / 360 - tx) * world, dy = (mercY(flat) - ty) * world;
      const d = Math.hypot(dx, dy);
      if (d <= bestD) { bestD = d; best = String(f.properties?.id); }
    }
    if (best) pressDest(best);
  };

  // Which sliding sheet is mounted right now. When it changes from one level to another, the incoming sheet is a
  // replacement for the one that was showing and starts where that one rested (see sheetPose) rather than from below
  // the screen. Read during render (the ref is only advanced after the commit), so it is a stable answer for the
  // render that mounts the new sheet.
  const sheetKind: 'country' | 'dest' | 'spot' | null =
    effSpot && spotFocusId ? 'spot'
    : mapState !== 'world' && effDest && !effSpot ? 'dest'
    : effCountry && !effDest && !effSpot ? 'country'
    : null;
  sheetKindRef.current = sheetKind;
  // ── Sheet swaps ──────────────────────────────────────────────────────────────────────────────────────────
  // Whenever the sheet on screen is replaced by another (country <-> destination <-> spot in any direction, or one
  // destination / country / spot's sheet by another of the same kind), the old sheet is kept on screen as a
  // non-interactive OUTGOING copy that slides off the bottom while the new sheet rises from below. The copy is drawn
  // from a snapshot of what the old sheet showed, starts where it rested (sheetPose), and removes itself when its
  // slide finishes. The live sheet is re-keyed per swap so it mounts fresh and pops up.
  // Not animated — the sheets just swap in place, as before — when the old sheet had no resting pose (full screen, or
  // already exiting) or the user is mid map gesture (the sheets stay peeked out of the way then).
  type SheetSnap = { identity: string; kind: 'country' | 'dest' | 'spot'; cluster: CountryCluster | null; dest: Destination | null; spots: Spot[]; focusId: string | null; liveKey?: number; nearLabel?: string; nearEyebrow?: 'SPOTS' | 'NEAR' };
  const sheetIdentity = sheetKind === 'country' ? `country:${effCountry?.countryCode}`
    : sheetKind === 'dest' ? `dest:${selectedDest?.id}`
    : sheetKind === 'spot' ? `spot:${nearCtx ? nearCtx.anchor.id : selectedSpot?.destinationId ?? selectedSpot?.id}` : null;
  const shownSnapRef = useRef<SheetSnap | null>(null);
  const swapRef = useRef({ identity: sheetIdentity as string | null, animate: false, enterFromPrevious: false, key: 0, seq: 0 });
  const leavingSheetRef = useRef<(SheetSnap & { seq: number }) | null>(null);
  const [, setLeavingTick] = useState(0);
  if (sheetIdentity !== swapRef.current.identity) {
    const prevSnap = shownSnapRef.current;
    const animate = !!(prevSnap && sheetIdentity && sheetPose.get() !== null && !isMapInteracting());
    const prevKey = swapRef.current.key;
    swapRef.current = {
      identity: sheetIdentity,
      animate,
      enterFromPrevious: !animate && !!prevSnap && !!sheetKind && prevSnap.kind !== sheetKind,
      key: swapRef.current.key + (animate ? 1 : 0),
      seq: swapRef.current.seq + 1,
    };
    if (animate && prevSnap) leavingSheetRef.current = { ...prevSnap, seq: swapRef.current.seq, liveKey: prevKey };
  }
  if (sheetKind && sheetIdentity) {
    shownSnapRef.current = {
      identity: sheetIdentity, kind: sheetKind, cluster: effCountry,
      // A spot sheet's destination is the SPOT's own (none when standalone), not whatever happens to be selected.
      dest: sheetKind === 'spot' && selectedSpot ? (nearCtx ? null : spotDestination(selectedSpot) ?? null) : selectedDest,
      spots: sheetKind === 'spot' ? carouselSpots : [], focusId: spotFocusId,
      nearLabel: sheetKind === 'spot' && nearCtx ? (nearCtx.district ?? nearCtx.near?.name) : undefined,
      nearEyebrow: nearCtx?.district ? 'SPOTS' : 'NEAR',
    };
  } else if (!sheetKind) {
    shownSnapRef.current = null;
  }
  const newSheetEnterFromPrevious = swapRef.current.enterFromPrevious;
  const sheetSwapKey = swapRef.current.key;
  const handleLeavingSheetExited = useCallback(() => {
    leavingSheetRef.current = null;
    setLeavingTick(t => t + 1);
  }, []);
  const noop = useCallback(() => {}, []);
  // The live destination sheet, and whether the one that was live leaves IN PLACE: when a destination's sheet is
  // replaced by a spot's or a country's (no destination sheet takes its place), the mounted sheet slides itself off
  // instead of being dropped and re-mounted as an outgoing copy (a second destination sheet mount, ~100 ms, in the
  // busiest commit of the swap). Same element position and key, so React keeps the instance.
  const liveDestSheet = mapState !== 'world' && !!effDest && !effSpot && !destAfterCamera;
  const destLeavesInPlace = !liveDestSheet && leavingSheetRef.current?.kind === 'dest' && !!leavingSheetRef.current.dest && leavingSheetRef.current.liveKey !== undefined;
  // The same for the spot sheet, when a spot's sheet gives way to a destination's or a country's (back to the destination).
  const liveSpotSheet = !!selectedSpot && !!spotFocusId;
  const spotLeavesInPlace = !liveSpotSheet && leavingSheetRef.current?.kind === 'spot' && !!leavingSheetRef.current.focusId && leavingSheetRef.current.liveKey !== undefined;
  // The pills' owner for this commit: the sheet sliding off while a swap animates, the live sheet otherwise. Applied before
  // the frame is drawn, in the same commit that mounts the outgoing copy and starts its slide, so the incoming sheet
  // mounting underneath never gets to move the pills.
  const pillOwner = pillOwnerFor({
    liveKind: sheetKind,
    leaving: !leavingSheetRef.current ? null : destLeavesInPlace ? 'dest-in-place' : spotLeavesInPlace ? 'spot-in-place' : 'copy',
  });
  const leavingNow = !!leavingSheetRef.current;
  const pillOwnerPrevRef = useRef({ owner: PILL_OWNER.none as number, leaving: false });
  useLayoutEffect(() => {
    const prev = pillOwnerPrevRef.current;
    if (prev.owner === pillOwner && prev.leaving === leavingNow) return;
    pillOwnerPrevRef.current = { owner: pillOwner, leaving: leavingNow };
    // The live sheet that will take the pills over when a swap's outgoing sheet finishes (handOverPills, on the UI thread).
    pillNextOwnerSV.value = leavingNow && sheetKind ? PILL_OWNER[sheetKind] : PILL_OWNER.none;
    // The outgoing sheet normally hands the pills over itself, the frame its slide ends; this catches the cases where it
    // did not (it unmounted or was replaced before finishing). Either way the pills fade in on the sheet now in place.
    const handedOver = prev.leaving && !leavingNow && pillOwnerSV.value === pillOwner;
    pillOwnerSV.value = pillOwner;
    if (prev.leaving && !leavingNow && !handedOver && pillOwner !== PILL_OWNER.none) {
      pillHandoverSV.value = 0;
      pillHandoverSV.value = withTiming(1, { duration: 160 });
    }
  }, [pillOwner, leavingNow]);
  const leavingSpot = spotLeavesInPlace ? leavingSheetRef.current! : null;
  // The "← Parent" labels: one for the live sheet and, during a swap, one for the sheet sliding off. Each shows only while
  // its sheet holds the pills (BackPillLabel), so the label switches on the UI thread the frame the pills pass over,
  // never a render early or late: selecting a spot keeps "← Country" on the destination sheet as it slides off, and back
  // to the destination its "← Country" shows only once the spot sheet has gone. A country sheet has no "← Parent".
  const liveBack = sheetKind === 'spot' ? { name: selectedDest?.name ?? null, owner: PILL_OWNER.spot, peekOnly: spotBackPeekOn }
    : sheetKind === 'dest' && selectedDest ? { name: selectedDest.country, owner: PILL_OWNER.dest, peekOnly: false }
    : null;
  const leavingSheet = leavingSheetRef.current;
  const leavingBack = !leavingSheet ? null : {
    name: leavingSheet.kind === 'spot' ? leavingSheet.dest?.name ?? null : leavingSheet.kind === 'dest' ? leavingSheet.dest?.country ?? null : null,
    owner: destLeavesInPlace ? PILL_OWNER.dest : spotLeavesInPlace ? PILL_OWNER.spot : PILL_OWNER.leavingCopy,
    peekOnly: leavingSheet.kind === 'spot' && !!leavingSheet.dest && !leavingSheet.nearLabel,
  };


  // Stable identities for the destination sheet's callback props (see useStableCallback).
  const destSheetOnClose = useStableCallback(handleCloseDestinationSheet);
  const destSheetOnExpand = useStableCallback(handleSheetExpand);
  const destSheetOnCollapse = useStableCallback(handleCloseSheet);
  const destSheetOnSelectSpot = useStableCallback(openSpot);
  const destSheetOnSnapStateChange = useStableCallback(handleSheetSnapStateChange);
  const destSheetIsMapInteracting = useStableCallback(isFingerDraggingMap);
  const destSheetIsPressBlocked = useStableCallback(pressBlocked);


  return (
    <View
      style={styles.root}
      onLayout={e => { mapViewHRef.current = e.nativeEvent.layout.height; }}
      onTouchStart={handleRootTouchStart}
      onTouchEnd={handleRootTouchEnd}
      onTouchCancel={handleRootTouchEnd}
    >
      {/* First in the tree, so its loads are queued before any photo's. */}

      {/* ── MAP ──────────────────────────────────────────────────────────── */}
      {styleResolved && (
      <MapboxGL.MapView
        style={StyleSheet.absoluteFill}
        // Globe at every zoom, never swapped. Mapbox's iOS SDK applies setProjection
        // instantly with no animated globe↔mercator transition (RNMBXMapView.swift), so
        // toggling this prop reads as a hard visual snap mid-flight. fitCountryDefaultView
        // is built around keeping this constant — see its own comment.
        projection="globe"
        rotateEnabled={false}
        pitchEnabled={false}
        {...(baseStyle
          ? { styleJSON: baseStyle }
          : { styleURL: MapboxGL.StyleURL.Light }
        )}
        onDidFinishLoadingMap={() => {
          setMapReady(true);
          // onDidFinishLoadingMap fires once the STYLE has loaded, but the globe's own
          // atmosphere/lighting shader keeps visibly settling for a bit after that — the
          // "shines white, then flashes" effect this delay is masking. There's no public event
          // for "the globe has visually settled," so a short fixed delay (chosen by eye,
          // comfortably past where the flash was observed to end) is the pragmatic fix, at the
          // cost of the app-loading screen staying up briefly after the map is technically
          // ready rather than exactly as long as necessary.
          if (onMapReady) setTimeout(onMapReady, 500);
        }}
        onCameraChanged={handleCameraChanged}
        onMapIdle={handleMapIdle}
        onPress={(e: any) => {
          // A tap that lands on a spot's NAME opens that spot, same as tapping its pin. The names are
          // plain overlays outside the marker's own box (they can't take touches), so the tap arrives
          // here as a map tap and is matched against the label rects the planner already computed.
          const c = e?.geometry?.coordinates;
          if (c && !pressBlocked()) {
            const { pxPerDegLng, rects } = spotLabelHitRef.current;
            const t = mercatorPx(c[0], c[1], pxPerDegLng);
            const tx = t.x, ty = -t.y;
            const PAD = 6;
            let hitId: string | null = null, best = Infinity;
            for (const { id, rect } of rects) {
              if (tx < rect.l - PAD || tx > rect.r + PAD || ty < rect.t - PAD || ty > rect.b + PAD) continue;
              const d = Math.abs(tx - (rect.l + rect.r) / 2) + Math.abs(ty - (rect.t + rect.b) / 2);
              if (d < best) { best = d; hitId = id; }
            }
            const hitSpot = hitId ? renderedSpots.find(r => r.item.id === hitId && !r.exiting)?.item : undefined;
            if (hitSpot) { openSpot(hitSpot); return; }
            // Same for a destination's name (drawn below its pin, outside the marker's box).
            const dh = destLabelHitRef.current;
            const dt = mercatorPx(c[0], c[1], dh.pxPerDegLng);
            let dHit: string | null = null, dBest = Infinity;
            for (const { id, rect } of dh.rects) {
              if (dt.x < rect.l - PAD || dt.x > rect.r + PAD || -dt.y < rect.t - PAD || -dt.y > rect.b + PAD) continue;
              const d = Math.abs(dt.x - (rect.l + rect.r) / 2) + Math.abs(-dt.y - (rect.t + rect.b) / 2);
              if (d < dBest) { dBest = d; dHit = id; }
            }
            const hitDest = dHit ? renderedPhotoDests.find(r => r.item.id === dHit && !r.exiting)?.item : undefined;
            if (hitDest) { if (selectedDest?.id === hitDest.id) handleResetToDest(); else handleMarkerPress(hitDest); return; }
          }
          searchInputRef.current?.blur();
          setSearchFocused(false);
          if (showMapMenuRef.current) { showMapMenuRef.current = false; setShowMapMenu(false); }
        }}
        logoEnabled={false}
        compassEnabled={false}
        scaleBarEnabled={false}
        attributionEnabled={false}
      >
        <MapboxGL.Camera
          ref={cameraRef}
          defaultSettings={CAMERA_DEFAULT_SETTINGS}
        />
        {/* Satellite imagery — layered on top of the (always-standard) base style and
            toggled purely via raster opacity, so switching map type never reloads the
            style and the MarkerView pins never disappear. */}
        <MapboxGL.RasterSource id="satelliteSource" url="mapbox://mapbox.satellite" tileSize={256} maxZoomLevel={22}>
          <MapboxGL.RasterLayer
            id="satelliteLayer"
            style={{ rasterOpacity: mapType === 'satellite' ? 1 : 0 }}
          />
        </MapboxGL.RasterSource>

        {/* Our own country + region border lines — drawn above the raster so they show on
            both backgrounds, and re-colored per map type via paint props (a live update,
            not a style reload). */}
        <MapboxGL.VectorSource id="adminBorders" url="mapbox://mapbox.mapbox-streets-v8">
          <MapboxGL.LineLayer
            id="regionBorderLine"
            sourceLayerID="admin"
            filter={['all',
              ['==', ['get', 'admin_level'], 1],
              ['!=', ['get', 'maritime'], 'true'],
              ['match', ['get', 'worldview'], ['all', 'US'], true, false],
            ] as any}
            style={{
              lineColor: mapType === 'satellite' ? '#D1D5DB' : '#AEB4BD',
              lineOpacity: 0.7,
              lineWidth: 0.7,
            }}
          />
          <MapboxGL.LineLayer
            id="countryBorderLine"
            sourceLayerID="admin"
            filter={['all',
              ['==', ['get', 'admin_level'], 0],
              ['!=', ['get', 'maritime'], 'true'],
              ['!=', ['get', 'disputed'], 'true'],
              ['match', ['get', 'worldview'], ['all', 'US'], true, false],
            ] as any}
            style={{
              lineColor: mapType === 'satellite' ? '#F3F4F6' : '#374151',
              lineOpacity: ['interpolate', ['linear'], ['zoom'],
                1, mapType === 'satellite' ? 0.6 : 0.35,
                6, mapType === 'satellite' ? 0.8 : 0.55] as any,
              lineWidth: ['interpolate', ['linear'], ['zoom'], 1, 0.7, 6, 1.3] as any,
            }}
          />
          {/* Disputed country borders: identical color/opacity/width to a normal country
              border, distinguished only by a dash pattern — kept in a separate layer (and
              excluded above) because disputed segments carry duplicate overlapping
              features per claimant, which doubled up and looked far brighter when they
              shared the solid countryBorderLine layer. The worldview filter (Mapbox's own
              convention for these boundaries — e.g. Crimea, Kashmir, Western Sahara have a
              separate line per cartographic perspective) picks a single consistent
              perspective ("all" + "US") instead of drawing every variant stacked on top of
              each other, which was the real cause of the extra-dark segments.  */}
          <MapboxGL.LineLayer
            id="disputedBorderLine"
            sourceLayerID="admin"
            filter={['all',
              ['==', ['get', 'admin_level'], 0],
              ['!=', ['get', 'maritime'], 'true'],
              ['==', ['get', 'disputed'], 'true'],
              ['match', ['get', 'worldview'], ['all', 'US'], true, false],
            ] as any}
            style={{
              lineColor: mapType === 'satellite' ? '#F3F4F6' : '#374151',
              lineOpacity: ['interpolate', ['linear'], ['zoom'],
                1, mapType === 'satellite' ? 0.6 : 0.35,
                6, mapType === 'satellite' ? 0.8 : 0.55] as any,
              lineWidth: ['interpolate', ['linear'], ['zoom'], 1, 0.7, 6, 1.3] as any,
              lineDasharray: [2, 2],
            }}
          />
        </MapboxGL.VectorSource>

        {/* Country boundary highlight — only while the COUNTRY itself is the selection: not once a
            destination (or one of its spots — a spot always has its destination selected too)
            is open, even one drilled into from this country, where selectedCountry deliberately
            stays set (see handleMarkerPress) and search sets it too (see handleSearchSelect).
            Going back up to the country ("‹ Country" or the breadcrumb's country segment, both
            via handleCountryPress) clears selectedDest, which brings the highlight back. Explicitly pinned
            below the stamp layer via belowLayerID (not just JSX order) since this block
            mounts/unmounts on every selection change, while the stamp layer mounts once —
            native insertion order otherwise depends on mount timing, not render position.
            Fill color depends on whether the selected country has been visited: the default
            emerald if so, gray if not. The BORDER (line) color keeps that
            same emerald for a VISITED country in both map views (it already reads clearly
            against satellite imagery) — only the unvisited gray border switches to white in
            satellite view, where the dark imagery leaves gray hard to see; standard map view
            keeps the existing gray border unchanged either way. */}
        {hlCountry && (() => {
          const selectedIsVisited = visitedCountryCodeSet.has(hlCountry.countryCode);
          const fillColor = selectedIsVisited ? '#22C55E' : '#FFFFFF';
          const lineColor = selectedIsVisited
            ? '#16A34A'
            : (mapType === 'satellite' ? '#FFFFFF' : '#4B5563');
          // A 10% tint over the whole country: emerald if visited, white if not.
          const fillOpacity = 0.10;
          // Unvisited in standard map view: a single gray line down the middle of the border, drawn over a
          // wider white casing so it stays readable against the light land, water and green of the map. (It
          // used to be the reverse — a white line over a dark casing — which read as two gray lines, one on
          // either side of the border.) The halo (glow) is white as well.
          const grayCenterOutline = !selectedIsVisited && mapType !== 'satellite';
          const outlineColor = grayCenterOutline ? '#6B7280' : lineColor;
          const glowColor = grayCenterOutline ? '#FFFFFF' : lineColor;
          // 0 once an X close has been tapped on this country (highlightClosingFor): the highlight fades out with the tap,
          // natively, instead of staying up until the close lands at the end of its slide.
          const hl = hlShown ? 1 : 0;
          return (
            <MapboxGL.VectorSource
              id="countryBoundaries"
              url="mapbox://mapbox.country-boundaries-v1"
            >
              <MapboxGL.FillLayer
                id="countryFill"
                sourceLayerID="country_boundaries"
                filter={['==', ['get', 'iso_3166_1'], hlCountry.countryCode]}
                belowLayerID="destStampCircles"
                style={{ fillColor, fillOpacity: fillOpacity * hl, fillOpacityTransition: HL_FADE }}
              />
              <MapboxGL.LineLayer
                id="countryGlowOuter"
                sourceLayerID="country_boundaries"
                filter={['==', ['get', 'iso_3166_1'], hlCountry.countryCode]}
                belowLayerID="destStampCircles"
                style={{ lineColor: glowColor, lineWidth: grayCenterOutline ? 14 : 12, lineOpacity: (grayCenterOutline ? 0.22 : 0.08) * hl, lineOpacityTransition: HL_FADE }}
              />
              <MapboxGL.LineLayer
                id="countryGlowInner"
                sourceLayerID="country_boundaries"
                filter={['==', ['get', 'iso_3166_1'], hlCountry.countryCode]}
                belowLayerID="destStampCircles"
                style={{ lineColor: glowColor, lineWidth: grayCenterOutline ? 7 : 6, lineOpacity: (grayCenterOutline ? 0.45 : 0.18) * hl, lineOpacityTransition: HL_FADE }}
              />
              <MapboxGL.LineLayer
                id="countryOutlineCasing"
                sourceLayerID="country_boundaries"
                filter={['==', ['get', 'iso_3166_1'], hlCountry.countryCode]}
                belowLayerID="destStampCircles"
                style={{ lineColor: '#FFFFFF', lineWidth: 3, lineOpacity: (grayCenterOutline ? 1 : 0) * hl, lineOpacityTransition: HL_FADE }}
              />
              <MapboxGL.LineLayer
                id="countryOutline"
                sourceLayerID="country_boundaries"
                filter={['==', ['get', 'iso_3166_1'], hlCountry.countryCode]}
                belowLayerID="destStampCircles"
                style={{ lineColor: outlineColor, lineWidth: grayCenterOutline ? 1.2 : 2, lineOpacity: (grayCenterOutline ? 1 : 0.7) * hl, lineOpacityTransition: HL_FADE }}
              />
            </MapboxGL.VectorSource>
          );
        })()}

        {/* Stamp pins — always shown, single source regardless of selection state */}
        <MapboxGL.ShapeSource
          id="destStamps"
          shape={stampGeoJSON}
          onPress={(e) => {
            const id = e.features.find(f => stampShown(Number(f.properties?.tier ?? 99)))?.properties?.id as string | undefined;
            if (id) pressDest(id);
          }}
        >
          <MapboxGL.CircleLayer
            id="destStampCircles"
            // Explicitly insert above the admin border layers rather than relying on JSX
            // declaration order — stamps must never render underneath country/region borders.
            aboveLayerID="disputedBorderLine"
            style={{
              circleRadius: STAMP_SIZE / 2,
              circleColor: ['get', 'color'] as any,
              circleStrokeWidth: 1.5,
              circleStrokeColor: 'white',
              // Rank-staggered reveal (see stampOpacityExpr): targets are always exactly
              // 0 or 1, and these native transitions cross-fade a tier's dots over 300ms
              // whenever it flips — so dots are never left half-faded once the camera
              // settles, but tiers still fade in/out gradually rather than blinking.
              circleOpacity: stampOpacityExpr,
              circleStrokeOpacity: stampOpacityExpr,
              circleOpacityTransition: { duration: 300, delay: 0 } as any,
              circleStrokeOpacityTransition: { duration: 300, delay: 0 } as any,
            }}
          />
        </MapboxGL.ShapeSource>

        {nativeDestPins && <DestPinImages specs={nativeDestPins.specs} />}
        {nativeDestPins && (
          <MapboxGL.ShapeSource
            id="destPhotos"
            shape={nativeDestPins.shape}
            // A tap takes a photo pin only when it lands on the pin (or its name) itself. With the default 44 pt box, a tap on a
            // dot found a nearby pin, often a hidden one (still in the data, see shows below) with a shown neighbour beside it,
            // and selected the neighbour.
            hitbox={{ width: 4, height: 4 }}
            onPress={(e) => {
              // Only a pin that shows takes the tap: not one a back or close plan has put in no layer (DEST_TIER_UNDRAWN), one whose
              // tier is switched off, one below its tier's gate (hidden natively before destTierOn catches up), or a handoff
              // destination whose spots have taken over.
              const shows = (f: GeoJSON.Feature) => {
                const tier = String(f.properties?.tier ?? '');
                if (tier === DEST_TIER_UNDRAWN || destTierOnRef.current.get(tier) === false || !destGateOn(tier, camZoomRef.current)) return false;
                return !(f.properties?.ho === 1 && hiddenDestIdsRef.current.has(String(f.properties?.id)));
              };
              const hit = e.features.find(shows);
              const id = hit?.properties?.id as string | undefined;
              // Only hidden pins under the tap: this source is drawn above the dots, so it took the tap from them. Hand it on.
              if (!id) { pressDotAt(e.coordinates.longitude, e.coordinates.latitude); return; }
              pressDest(id);
            }}
          >
            {[...destTierOrder().map((tier, i, all) => (
              <MapboxGL.SymbolLayer
                key={tier || 'ungated'}
                id={`destPhotoSymbols-${tier || 'ungated'}`}
                aboveLayerID={i === 0 ? 'destStampCircles' : `destPhotoSymbols-${all[i - 1] || 'ungated'}`}
                filter={['all', ['==', ['get', 'tier'], tier], ['!=', ['get', 'ho'], 1]] as any}
                // The tier's gate is in its opacity (destTierStyle): Mapbox hides it the frame the camera zooms out past
                // the gate, where destTierOn only learns of the zoom a render later (half a second and more behind a fast
                // pinch, in which the pins of the tiers the camera had already left stayed up and piled together). The
                // fade back in on the way in is still destTierOn's. A close or back plan (backPlan), whose fly-to can dip
                // below the target's gates on its way out, moves the pins it shows to the ungated '' layer instead.
                style={destTierStyle(tier, destTierOn(tier))}
              />
            )),
            // The handoff layers (see handoffDests): a fixed pool, always mounted; slot k draws the destination assigned to it
            // and fades it out once its spot pins have taken over. An empty slot draws nothing.
            ...Array.from({ length: HANDOFF_MAX }, (_, k) => {
              const l = handoffLayers[k];
              const tiers = destTierOrder();
              return (
                <MapboxGL.SymbolLayer
                  key={`destHandoff-${k}`}
                  id={`destHandoff-${k}`}
                  aboveLayerID={k === 0 ? `destPhotoSymbols-${tiers[tiers.length - 1] || 'ungated'}` : `destHandoff-${k - 1}`}
                  filter={['all', ['==', ['get', 'ho'], 1], ['==', ['get', 'hos'], k]] as any}
                  // Its destination's tier gate is in its opacity, as for the tier layers above.
                  // An empty slot keeps its last state; a destination joins it only once it rests in that destination's state.
                  style={l.style}
                />
              );
            })]}
          </MapboxGL.ShapeSource>
        )}

        {/* Collapsed spot pins: a small photo-less pin for every revealed spot beyond the MAX_SPOT_PINS that
            hold a full photo pin. A native layer (no MarkerView per spot), drawn beneath the destination
            stamps and photo pins, and present for exactly as long as the full pin would have been. */}
        <SpotPinImages />
        <SpotPhotoImages specs={nativeSpotPins.specs} onReady={handleSpotPhotoReady} />
        <MapboxGL.ShapeSource
          id="spotPins"
          shape={nativeSpotPins.shape}
          hitbox={{ width: 32, height: 40 }}
          onPress={(e) => {
            // Only a pin that shows takes the tap: a spot stays in the data below the zoom its pin appears at (its band's
            // layer has that as its min zoom), and a tap there used to open a spot with nothing drawn under the finger.
            const shown = e.features.filter(spotPinShows);
            const id = pickSpotPinAt(shown, e.coordinates.longitude, e.coordinates.latitude);
            const spot = id ? SPOT_BY_ID.get(id) : undefined;
            if (spot) { if (!pressBlocked()) openSpot(spot); return; }
            // Only hidden pins under the tap: hand it on to a destination dot there, if one shows (as the photo pins do).
            pressDotAt(e.coordinates.longitude, e.coordinates.latitude);
          }}
        >
          {spotFadeLayers.under}
          {spotBandLayers as any /* an array of layers: ShapeSource flattens it (see spotBandLayers) */}
          {spotFadeLayers.over as any}
          {/* The selected spot, above every other spot pin and above the destination dots (destStampCircles; the other spot
              layers sit below them), so zoomed out it is not buried under the dots: its small pin until its photo is
              registered, then its photo pin and name, the same images and text as the layers above, always drawn. The small
              pin, the photo pin and its outline are chained (aboveLayerID) so they keep that order. */}
          <MapboxGL.SymbolLayer
            id="spotSelectedMini"
            aboveLayerID="destStampCircles"
            filter={['all', ['==', ['get', 'sel'], 1], ['==', ['get', 'img'], '']] as any}
            // iconSize set to 1 outright: a style key deleted from a layer keeps its last value on the native layer, and
            // the selected pin stayed 1.2x after a trial of that size was reverted.
            style={{ iconImage: ['get', 'mini'] as any, iconSize: 1, iconAnchor: 'bottom', iconAllowOverlap: true, iconIgnorePlacement: true }}
          />
          <MapboxGL.SymbolLayer
            id="spotSelectedPhoto"
            aboveLayerID="spotSelectedMini"
            filter={['all', ['==', ['get', 'sel'], 1], ['!=', ['get', 'img'], '']] as any}
            style={{
              iconImage: ['get', 'img'] as any,
              iconSize: 1,
              iconAnchor: 'bottom',
              iconAllowOverlap: true,
              iconIgnorePlacement: true,
              textField: ['get', 'label'] as any,
              textFont: ['DIN Pro Bold', 'Arial Unicode MS Bold'],
              textSize: 12,
              textMaxWidth: 10,
              textAnchor: ['case', ['==', ['get', 'side'], 'left'], 'right', 'left'] as any,
              textOffset: ['case', ['==', ['get', 'side'], 'left'], ['literal', [-1.5, 0]], ['literal', [1.5, 0]]] as any,
              textJustify: 'auto',
              textTranslate: [0, -23],
              textAllowOverlap: true,
              textIgnorePlacement: true,
              textColor: mapType === 'satellite' ? '#FFFFFF' : '#111827',
              textHaloColor: mapType === 'satellite' ? '#000000' : '#FFFFFF',
              textHaloWidth: 1.5,
            }}
          />
          {/* The selected spot's outline over its photo pin: its rim and tail in grey instead of white, or still
              green when the spot is visited, so the selected pin stands out (SpotPhotoImages' SPOT_SELECTED_RING
              and SPOT_SELECTED_RING_VISITED, anchored at the pin's tip like the pin). The
              same feature as the photo pin, so the two appear together. (A white halo, then a drop shadow, were tried first.) */}
          <MapboxGL.SymbolLayer
            id="spotSelectedRing"
            aboveLayerID="spotSelectedPhoto"
            filter={['all', ['==', ['get', 'sel'], 1], ['!=', ['get', 'img'], '']] as any}
            style={{
              iconImage: ['case', ['==', ['get', 'vis'], 1], SPOT_SELECTED_RING_VISITED, SPOT_SELECTED_RING] as any,
              iconSize: 1, iconAnchor: 'bottom', iconAllowOverlap: true, iconIgnorePlacement: true,
            }}
          />
        </MapboxGL.ShapeSource>

        {/* All MarkerViews require the map style to be loaded before Mapbox can
            project coordinates to screen positions. Gate on mapReady. */}
        {mapReady && <>

{/* Country cluster pills — a stable, always-on layer for every country except the one
            currently selected (replaced by its breadcrumb pill instead). Memoized above so
            the marker instances are reused verbatim across pan re-renders. */}
        {countryPillMarkers}

        {/* Destination photo pins — the finalized priority+collision plan from destPinPlan.
            Everything else already has a stamp (CircleLayer above); nothing is ever hidden.
            Memoized above so pins don't re-sync (and flicker) on every pan frame. */}
        {destPhotoMarkers}

        {/* The selected spot is drawn by the map itself (spotSelected* in the spotPins source), not as a marker. */}


        </>}
      </MapboxGL.MapView>
      )}

      {/* ── Search backdrop — white fill behind the focused search bar + results, so the
          search interface is the same whether opened from here or from the Explore sheet.
          Tapping the blank area closes search. Below the search wrap (zIndex 20). ────────── */}
      <Reanimated.View
        style={[StyleSheet.absoluteFill, { backgroundColor: 'white', zIndex: 19 }, searchBackdropStyle]}
        pointerEvents={searchFocused ? 'auto' : 'none'}
      >
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={closeSearch}
        />
      </Reanimated.View>

      {/* ── Search bar (world mode only) ─────────────────────────────────── */}
      {/* Static left:12/right:12 (full width) at all times — opacity/transform below run on
          the native driver (worldPillAnim/worldPillScale), which can't share a style array
          with a JS-driven layout animation (see searchWidthAnim's own comment). The actual
          expand/collapse instead animates the inner row's own `width` on a separate node. */}
      <Animated.View
        style={[styles.searchWrap, {
          top: insets.top + 10,
          right: 12,
          opacity: worldPillAnim,
          transform: [{ scale: worldPillScale }],
        }]}
        pointerEvents={mapState === 'world' && !selectedCountry ? 'box-none' : 'none'}
      >
        <Animated.View style={[styles.searchRow, { width: searchWidthAnim }]}>
          <View style={[styles.searchBar, styles.searchBarFlex, searchFocused && styles.searchBarFocused]}>
            <Search size={15} color="#9CA3AF" />
            <TextInput
              ref={searchInputRef}
              style={styles.searchInput}
              placeholder="Search countries, destinations, spots"
              placeholderTextColor="#9CA3AF"
              value={searchQuery}
              onChangeText={setSearchQuery}
              onFocus={() => { setSearchFocused(true); setShowMapMenu(false); }}
              onBlur={() => setTimeout(() => setSearchFocused(false), 150)}
              returnKeyType="search"
              autoCorrect={false}
              autoCapitalize="none"
            />
            {searchQuery ? (
              <Pressable onPress={() => { setSearchQuery(''); searchInputRef.current?.focus(); }} hitSlop={8}>
                <X size={15} color="#9CA3AF" />
              </Pressable>
            ) : null}
          </View>
          {searchFocused && (
            <Pressable
              style={styles.searchCloseBtn}
              onPress={closeSearch}
              hitSlop={6}
            >
              <X size={18} color="#111827" />
            </Pressable>
          )}
        </Animated.View>


        {/* Search results (or, with no query yet, any suggestions — see computeSuggestions; with
            none, no dropdown at all) — capped above the keyboard (searchResultsMaxHeight) and
            scrollable once results overflow it. */}
        {searchFocused && (searchQuery.trim().length > 0 || searchSuggestions.length > 0) && (
          <ScrollView
            style={[styles.searchResultsList, { maxHeight: searchResultsMaxHeight }]}
            contentContainerStyle={{ paddingRight: 2 }}
            keyboardShouldPersistTaps="handled"
            showsVerticalScrollIndicator
            indicatorStyle="black"
            persistentScrollbar
            // Native scroll indicators render flush to the view's raw edge, ignoring
            // borderRadius/overflow:hidden clipping — nudging it inward on all sides keeps
            // it inside the rounded corners instead of poking through them (iOS-only prop;
            // Android's own scrollbar already respects the clip).
            scrollIndicatorInsets={{ top: 4, right: 3, bottom: 4 }}
          >
            <SearchResultRows
              query={searchQuery}
              results={searchResults}
              sections={searchSuggestions}
              onSelect={handleSearchSelect}
              onClearRecent={clearRecentSearches}
              onRemoveRecent={item => removeRecentSearch(toRecentSearch(item))}
            />
          </ScrollView>
        )}
      </Animated.View>

      {/* ── Breadcrumb (country + destination modes) ─────────────────────── */}
      {(selectedCountry || selectedDest || selectedSpot) && (
        // Two nested views on purpose: the outer carries the Reanimated gate (panned-away /
        // peeking) and the inner keeps the existing core-Animated, native-driven entrance
        // fade. Merging a Reanimated style and a native-driven core-Animated style onto one
        // view throws "Attempting to run JS driven animation on animated node that has been
        // moved to native" — the same reason the back pill below is split in two.
        <Reanimated.View
          style={[styles.breadcrumbBar, { top: insets.top + 10 }, crumbGateStyle]}
          pointerEvents={crumbInteractive ? 'box-none' : 'none'}
        >
        <Animated.View
          style={{
            opacity: breadcrumbAnim,
            transform: [{ scale: breadcrumbScale }],
            alignItems: 'center', maxWidth: '100%',
          }}
          pointerEvents="box-none"
        >
          {shownCrumb?.standalone ? (
            /* Standalone spot: its country alone (it has no destination to name). A tap flies to the country's default
               view, like the country segment of the destination breadcrumb. */
            <Pressable
              style={styles.breadcrumbPillBlack}
              onLayout={e => { crumbWidthSV.value = e.nativeEvent.layout.width; }}
              onPress={handleZoomToCountry}
              hitSlop={6}
            >
              <View pointerEvents="none" style={styles.crumbBlackBg} />
              <View style={styles.breadcrumbPillRow}>
                <View style={styles.bcFlagCircle}>
                  <View style={styles.bcFlagClip}>
                    <FlagImage code={shownCrumb.countryCode} style={styles.bcFlagImg} />
                  </View>
                </View>
                <Text style={styles.breadcrumbTxtLight}>{shownCrumb.country}</Text>
              </View>
            </Pressable>
          ) : shownCrumb && !shownCrumb.countryOnly ? (
            /* Destination view: single white pill (fixed height) so black segment overflows below */
            <View style={styles.breadcrumbPillWhite} onLayout={e => { crumbWidthSV.value = e.nativeEvent.layout.width; }}>
              <Reanimated.View pointerEvents="none" style={[styles.crumbWhiteBg, { right: CRUMB_ARROW_SLOT }, destCrumbLeft]} />
              <Reanimated.View pointerEvents="none" style={[styles.crumbWhiteBg, { left: CRUMB_ARROW_SLOT }, destCrumbRight]} />
              <AnimatedPressable style={[styles.breadcrumbSegmentInactive, destCrumbLeft]} onPress={handleZoomToCountry} hitSlop={6}>
                <View style={styles.bcFlagCircle}>
                  <View style={styles.bcFlagClip}>
                    <FlagImage
                      code={shownCrumb.countryCode}
                      style={styles.bcFlagImg}
                    />
                  </View>
                </View>
                <Text style={styles.breadcrumbTxtDark}>{shownCrumb.country}</Text>
              </AnimatedPressable>
              <Pressable style={styles.breadcrumbSegmentActive} onPress={handleResetToDest} hitSlop={6}>
                <Reanimated.View pointerEvents="none" style={[styles.crumbBlackBg, { right: CRUMB_ARROW_SLOT }, destCrumbLeft]} />
                <Reanimated.View pointerEvents="none" style={[styles.crumbBlackBg, { left: CRUMB_ARROW_SLOT }, destCrumbRight]} />
                <Reanimated.View style={[styles.crumbArrow, destCrumbLeft, destArrowStyle]}>
                  <CornerUpLeft size={14} color="rgba(255,255,255,0.9)" strokeWidth={2.5} />
                </Reanimated.View>
                <Reanimated.View style={[styles.breadcrumbPillRow, destCrumbRight]}>
                  <Text style={styles.breadcrumbTxtLight} numberOfLines={1} ellipsizeMode="tail">{shownCrumb.name}</Text>
                </Reanimated.View>
              </Pressable>
            </View>
          ) : crumbCountry ? (
            /* Country view: black pill — arrow slides in when user pans/zooms away */
            <Pressable
              style={styles.breadcrumbPillBlack}
              onLayout={e => { crumbWidthSV.value = e.nativeEvent.layout.width; }}
              onPress={handleResetToCountry}
              hitSlop={6}
            >
              <Reanimated.View pointerEvents="none" style={[styles.crumbBlackBg, { right: CRUMB_ARROW_SLOT }, countryCrumbLeft]} />
              <Reanimated.View pointerEvents="none" style={[styles.crumbBlackBg, { left: CRUMB_ARROW_SLOT }, countryCrumbRight]} />
              <Reanimated.View style={[styles.crumbArrow, countryCrumbLeft, countryArrowStyle]}>
                <CornerUpLeft size={14} color="rgba(255,255,255,0.9)" strokeWidth={2.5} />
              </Reanimated.View>
              <Reanimated.View style={[styles.breadcrumbPillRow, countryCrumbRight]}>
                <View style={styles.bcFlagCircle}>
                  <View style={styles.bcFlagClip}>
                    <FlagImage
                      code={crumbCountry.countryCode}
                      style={styles.bcFlagImg}
                    />
                  </View>
                </View>
                <Text style={styles.breadcrumbTxtLight}>{crumbCountry.country}</Text>
              </Reanimated.View>
            </Pressable>
          ) : null}
        </Animated.View>
        </Reanimated.View>
      )}


      {/* ── Layers pill — a single continuous capsule, not a button with a separate
          dropdown floating below it. Closed, it's just a circle (the Layers icon); opening
          grows THAT SAME shape straight down into a taller capsule that reveals the two
          option rows beneath it, rounded top and bottom throughout. Fades out while the
          search bar is focused (layersPillFadeStyle) since the expanded search bar then
          occupies this same corner. ──────────────────────────────────────────────────── */}
      <Reanimated.View
        style={[styles.mapTypeWrap, { top: insets.top + 10 }, layersPillFadeStyle, layersShiftStyle]}
        onTouchStart={() => { lastMenuOpenRef.current = Date.now(); }}
        pointerEvents={searchFocused ? 'none' : 'auto'}
      >
        <Reanimated.View style={[styles.mapPill, mapPillStyle]}>
          <Pressable style={styles.mapPillBtn}
            onPress={() => {
              const next = !showMapMenuRef.current;
              showMapMenuRef.current = next;   // sync before re-render so MapView guard sees it
              setShowMapMenu(next);
            }}>
            <Layers size={18} color="#111827" />
          </Pressable>
          <View style={styles.mapPillDivider} pointerEvents="none" />
          <View pointerEvents={showMapMenu ? 'auto' : 'none'}>
            {MAP_TYPES.map((m, i) => {
              const active = m.key === mapType;
              const Swatch = m.key === 'standard' ? StandardSwatch : SatelliteSwatch;
              return (
                <React.Fragment key={m.key}>
                  {i > 0 && <View style={styles.mapPillOptionDivider} pointerEvents="none" />}
                  <Pressable
                    style={[styles.mapPillOption, active && styles.mapPillOptionActive]}
                    onPress={() => { setMapType(m.key); setShowMapMenu(false); }}>
                    <View style={[styles.mapPillSwatch, active && styles.mapPillSwatchActive]}>
                      <Swatch />
                    </View>
                    {active && (
                      <View style={styles.mapPillOptionCheck}>
                        <Check size={9} color="white" strokeWidth={3} />
                      </View>
                    )}
                  </Pressable>
                </React.Fragment>
              );
            })}
          </View>
        </Reanimated.View>
      </Reanimated.View>

{/* ── Explore sheet — the world-view default, replacing the old standalone Explore tab.
          Shown whenever nothing is selected; hidden the instant the user drills into a
          country/destination/spot, exactly like the other sheets are mutually exclusive
          with each other. ─────────────────────────────────────────────────────────────── */}
      {/* Stays mounted (hidden off-screen) behind a selection, so closing it slides the sheet straight back up, and
          (hidden in place) while search is open, so closing search shows it again at once, where it was. It used to
          unmount for search and be built again on the close, its whole feed, which held it back a noticeable moment. */}
      <ExploreSheet
        hidden={!!(selectedCountry || selectedDest || selectedSpot)}
        searching={searchFocused}
        collapseSignal={peekSheetSignal}
        onSnapStateChange={handleExploreSnapChange}
        onSelectDestination={handleExploreSelect}
        onMountSnap={handleExploreMountSnap}
        mapGestureAtSV={mapGestureAtSV}
        onSearchPress={handleExploreSearchPress}
      />

{/* ── Country sheet ─────────────────────────────────────────────────── */}
      {effCountry && !effDest && !effSpot && (
        <CountrySheet
          key={`country-${sheetSwapKey}`}
          cluster={effCountry}
          slideInMs={sheetOverride ? COUNTRY_BACK_SLIDE_MS : undefined}
          onClose={handleCloseCountry}
          onSelectDestination={handleMarkerPress}
          onExpand={handleSheetExpand}
          onCollapse={handleCloseSheet}
          pillOffsetSV={upPillBottomSV}
          pillOwnerSV={pillOwnerSV}
          pillNextOwnerSV={pillNextOwnerSV}
          pillHandoverSV={pillHandoverSV}
          pillOwnerId={PILL_OWNER.country}
          pillFullSV={upPillFullSV}
          collapseSignal={collapseSheetSignal}
          peekSignal={peekSheetSignal}
          peekSV={peekSheetSV}
          exitSignal={sheetExitSignal}
          exitSV={sheetExitSV}
          onExitDone={onSheetExited}
          isMapInteracting={isFingerDraggingMap}
          isPressBlocked={pressBlocked}
          enterFromPrevious={newSheetEnterFromPrevious}
          mapGestureAtSV={mapGestureAtSV}
          initialTab={countryInitialTab}
          initialSnap={countryInitialSnap}
          // Wasn't wired before — sheetSnapStateRef (shared with DestinationSheet/SpotSheet's
          // own peek-on-pan gate) went stale at whatever it last was BEFORE the country sheet
          // opened, and stayed stale for as long as the country sheet was shown (it has no
          // 'peek' state itself, so nothing ever corrected the ref back). The next
          // destination/spot sheet opened afterward could then read that stale value and
          // silently skip its own first peek-on-pan bump. CountrySheet already implements
          // and calls onSnapStateChange with its own 'collapsed'/'full' states — just never
          // had anywhere to report to.
          onSnapStateChange={handleSheetSnapStateChange}
        />
      )}

      {/* ── Unified destination sheet — hidden while a spot sheet is open on top */}
      {(liveDestSheet || destLeavesInPlace) && (
        <DestinationSheet
          key={liveDestSheet ? `dest-${sheetSwapKey}` : `dest-${leavingSheetRef.current!.liveKey}`}
          destination={liveDestSheet ? selectedDest! : leavingSheetRef.current!.dest!}
          leaveNow={!liveDestSheet}
          onExited={handleLeavingSheetExited}
          onClose={destSheetOnClose}
          onExpand={destSheetOnExpand}
          onCollapse={destSheetOnCollapse}
          onSelectSpot={destSheetOnSelectSpot}
          onCollapsedTopChange={setDestCardTop}
          pillOffsetSV={upPillBottomSV}
          pillOwnerSV={pillOwnerSV}
          pillNextOwnerSV={pillNextOwnerSV}
          pillHandoverSV={pillHandoverSV}
          pillOwnerId={PILL_OWNER.dest}
          leaveEarlySV={destLeaveEarlySV}
          pillFullSV={upPillFullSV}
          collapseSignal={collapseSheetSignal}
          peekSignal={peekSheetSignal}
          peekSV={peekSheetSV}
          exitSignal={sheetExitSignal}
          exitSV={sheetExitSV}
          onExitDone={onSheetExited}
          isMapInteracting={destSheetIsMapInteracting}
          isPressBlocked={destSheetIsPressBlocked}
          enterFromPrevious={newSheetEnterFromPrevious}
          mapGestureAtSV={mapGestureAtSV}
          onSnapStateChange={destSheetOnSnapStateChange}
        />
      )}

      {/* ── Spot sheet — swipeable carousel of the destination's spots, expandable to full */}
      {(liveSpotSheet || spotLeavesInPlace) && (
        <SpotSheet
          key={liveSpotSheet ? `spot-${sheetSwapKey}` : `spot-${leavingSpot!.liveKey}`}
          spots={liveSpotSheet ? carouselSpots : leavingSpot!.spots}
          focusSpotId={liveSpotSheet ? spotFocusId! : leavingSpot!.focusId!}
          destination={liveSpotSheet ? (nearCtx ? null : spotDestination(selectedSpot!) ?? null) : leavingSpot!.dest}
          nearLabel={liveSpotSheet ? (nearCtx ? (nearCtx.district ?? nearCtx.near?.name) : undefined) : leavingSpot!.nearLabel}
          nearEyebrow={liveSpotSheet ? (nearCtx?.district ? 'SPOTS' : 'NEAR') : leavingSpot!.nearEyebrow}
          leaveNow={!liveSpotSheet}
          onExited={handleLeavingSheetExited}
          onClose={handleCloseSpot}
          onExpand={handleSheetExpand}
          onCollapse={handleCloseSheet}
          onActiveSpotChange={handleActiveSpotChange}
          pillOffsetSV={upPillBottomSV}
          pillOwnerSV={pillOwnerSV}
          pillNextOwnerSV={pillNextOwnerSV}
          pillHandoverSV={pillHandoverSV}
          pillOwnerId={PILL_OWNER.spot}
          pillFullSV={upPillFullSV}
          peekSignal={peekSheetSignal}
          peekSV={peekSheetSV}
          exitSignal={sheetExitSignal}
          exitSV={sheetExitSV}
          onExitDone={onSheetExited}
          isMapInteracting={isFingerDraggingMap}
          isPressBlocked={pressBlocked}
          enterFromPrevious={newSheetEnterFromPrevious}
          mapGestureAtSV={mapGestureAtSV}
          onSnapStateChange={handleSheetSnapStateChange}
          // A standalone spot has no destination sheet to open a list in.
          // While leaving, the header keeps its back chevron (inert): dropping it re-laid the header out as it slid.
          onTitlePress={liveSpotSheet ? (selectedDest && !nearCtx ? handleUpNav : undefined) : leavingSpot!.dest && !leavingSpot!.nearLabel ? noop : undefined}
          collapseSignal={collapseSheetSignal}
        />
      )}

{/* ── Outgoing copy of the sheet a country <-> destination swap is replacing — drawn ABOVE the incoming sheet so its slide down is visible while the new one rises beneath it ── */}
      {leavingSheetRef.current && (
        <View pointerEvents="none" style={StyleSheet.absoluteFill}>
          {leavingSheetRef.current.kind === 'country' && leavingSheetRef.current.cluster && (
            <CountrySheet
              key={`leaving-country-${leavingSheetRef.current.seq}`}
              pillOffsetSV={upPillBottomSV}
              pillOwnerSV={pillOwnerSV}
              pillNextOwnerSV={pillNextOwnerSV}
              pillHandoverSV={pillHandoverSV}
              pillOwnerId={PILL_OWNER.leavingCopy}
              cluster={leavingSheetRef.current.cluster}
              onClose={noop}
              onSelectDestination={noop}
              leaving
              onExited={handleLeavingSheetExited}
              enterFromPrevious
            />
          )}
          {leavingSheetRef.current.kind === 'spot' && leavingSheetRef.current.focusId && !spotLeavesInPlace && (
            <SpotSheet
              key={`leaving-spot-${leavingSheetRef.current.seq}`}
              pillOffsetSV={upPillBottomSV}
              pillFullSV={upPillFullSV}
              pillOwnerSV={pillOwnerSV}
              pillNextOwnerSV={pillNextOwnerSV}
              pillHandoverSV={pillHandoverSV}
              pillOwnerId={PILL_OWNER.leavingCopy}
              spots={leavingSheetRef.current.spots}
              focusSpotId={leavingSheetRef.current.focusId}
              destination={leavingSheetRef.current.dest}
              onClose={noop}
              leaving
              onExited={handleLeavingSheetExited}
              enterFromPrevious
            />
          )}
          {leavingSheetRef.current.kind === 'dest' && leavingSheetRef.current.dest && !destLeavesInPlace && (
            <DestinationSheet
              key={`leaving-dest-${leavingSheetRef.current.seq}`}
              pillOffsetSV={upPillBottomSV}
              pillFullSV={upPillFullSV}
              pillOwnerSV={pillOwnerSV}
              pillNextOwnerSV={pillNextOwnerSV}
              pillHandoverSV={pillHandoverSV}
              pillOwnerId={PILL_OWNER.leavingCopy}
              destination={leavingSheetRef.current.dest}
              onClose={noop}
              onSelectSpot={noop}
              leaving
              onExited={handleLeavingSheetExited}
              enterFromPrevious
            />
          )}
        </View>
      )}

      {/* ── Back pill — visible through collapsed/full for the country, destination, AND
          spot sheets now (each one's own close button was removed in favor of this pill
          gliding to take its place at full screen — see each sheet's own pillOffsetSV
          reaction). Rendered after the sheets above (not before) so it reliably paints on
          top of them, reinforcing its zIndex rather than depending on it alone. */}
      {(selectedCountry || selectedDest || selectedSpot) && (
        // `bottom` lives on this outer Reanimated wrapper (a UI-thread shared value, written
        // to directly by DestinationSheet — see pillOffsetSV — with no JS-thread hop, so it
        // glides exactly as smoothly as the sheet itself), separate from the inner view's
        // native-driven opacity/scale. Kept as two nested views (rather than merging the
        // styles) since mixing a Reanimated-driven style and a core-Animated native-driven
        // style on the *same* view previously threw "Attempting to run JS driven animation on
        // animated node that has been moved to native".
        <Reanimated.View
          style={[styles.upPillWrap, upPillWrapStyle]}
          pointerEvents="box-none"
        >
          <Animated.View
            style={{ opacity: breadcrumbAnim, transform: [{ scale: breadcrumbScale }] }}
          >
            {(() => {
              // Full-screen: a simple down arrow that collapses the sheet back to its bottom-screen carousel view, in
              // place of the X. Half-screen and peek: an X that closes to the map. Beside it, "← Parent" (a spot's
              // destination, a destination's country; a country, and a standalone spot with no destination selected,
              // have none), which fades out as the sheet slides up to full screen and back in as it slides down
              // (upPillBackPeekStyle), rather than popping when the snap state flips.
              const full = mapState === 'sheet';
              // A spot's carousel title is its destination's name and goes back to it (SpotSheet onTitlePress). At peek the
              // carousel is out of sight, so the pill then fades in to name the destination (peekOnly). A carousel titled by
              // something else (a standalone spot's district) keeps the pill throughout.
              return (
                <View style={styles.upPillRow}>
                  <Pressable
                    // Decided at the tap from where the sheet actually is, so a tap mid-drag matches the icon showing.
                    onPress={() => (upPillFullSV.value >= 0.5 ? handlePillCollapse() : handleCloseToMap())}
                    hitSlop={6}
                  >
                    <Reanimated.View style={[styles.upPill, styles.upPillFixed, styles.upPillRound, upPillChromeStyle]}>
                      <Reanimated.View style={[styles.upPillIcon, upPillXStyle]}>
                        <X size={15} color="#374151" strokeWidth={2.5} />
                      </Reanimated.View>
                      <Reanimated.View style={[styles.upPillIcon, upPillArrowStyle]}>
                        <ChevronDown size={24} color="#374151" strokeWidth={2.5} />
                      </Reanimated.View>
                    </Reanimated.View>
                  </Pressable>
                  <View>
                    {!!liveBack?.name && (
                      <BackPillLabel
                        key={`live-${liveBack.owner}-${liveBack.peekOnly}-${liveBack.name}`}
                        name={liveBack.name}
                        ownerId={liveBack.owner}
                        peekOnly={liveBack.peekOnly}
                        ownerSV={pillOwnerSV}
                        fullSV={upPillFullSV}
                        peekSV={pillPeekSV}
                        onPress={handleUpNav}
                        pointerEvents={full || (liveBack.peekOnly && !sheetPeeking) ? 'none' : 'auto'}
                      />
                    )}
                    {!!leavingBack?.name && (
                      <View pointerEvents="none" style={styles.upPillLeavingLabel}>
                        <BackPillLabel
                          key={`leaving-${leavingSheet!.seq}`}
                          name={leavingBack.name}
                          ownerId={leavingBack.owner}
                          peekOnly={leavingBack.peekOnly}
                          ownerSV={pillOwnerSV}
                          fullSV={upPillFullSV}
                          peekSV={pillPeekSV}
                          pointerEvents="none"
                        />
                      </View>
                    )}
                  </View>
                </View>
              );
            })()}
          </Animated.View>
        </Reanimated.View>
      )}

      {/* "Marked visited · Add details · Undo" after a one-tap Mark Visited, from any sheet: just above the Explore and
          Profile tabs, where this screen ends. (It was once hidden, but by the sheets drawn over it, not the tab bar.) */}
      <VisitToastHost bottom={8} />
    </View>
  );
}

// One "← Parent" label beside the X, belonging to one sheet (ownerId): shown only while that sheet holds the pills,
// faded out as the sheet slides up to full screen, and for a spot of a destination (peekOnly) shown only at peek. Keyed by
// its content where it is rendered, so any change mounts a new one: an animated style's first value is computed in the
// render that mounts it, so the label's text and its visibility always arrive in the same frame. (A style's later inputs
// reach the screen only after the commit, which let a new label show for a frame or two before it was hidden.)
function BackPillLabel({ name, ownerId, peekOnly, ownerSV, fullSV, peekSV, onPress, pointerEvents }: {
  name: string; ownerId: number; peekOnly: boolean;
  ownerSV: SharedValue<number>; fullSV: SharedValue<number>; peekSV: SharedValue<number>;
  onPress?: () => void; pointerEvents: 'auto' | 'none';
}) {
  const style = useAnimatedStyle(() => ({
    opacity: (ownerSV.value === ownerId ? 1 : 0)
      * rInterpolate(fullSV.value, [0, 0.6], [1, 0], RExtrapolation.CLAMP)
      * (peekOnly ? peekSV.value : 1),
  }));
  return (
    <Reanimated.View style={style} pointerEvents={pointerEvents}>
      <Pressable style={[styles.upPill, styles.upPillFixed]} onPress={onPress} disabled={!onPress} hitSlop={6}>
        <Text style={styles.upPillArrow}>←</Text>
        <Text style={styles.upPillTxt} numberOfLines={1}>{name}</Text>
      </Pressable>
    </Reanimated.View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },

  // Country cluster pills
  countryDotCircle: {
    width: 22, height: 22, borderRadius: 11,
    backgroundColor: '#fff',
    alignItems: 'center', justifyContent: 'center',
    shadowColor: '#000', shadowOpacity: 0.2, shadowRadius: 4,
    shadowOffset: { width: 0, height: 1 }, elevation: 4,
  },
  countryDotClip: { width: 19, height: 19, borderRadius: 9.5, overflow: 'hidden' },
  countryDotImg:  { width: 19, height: 19 },
  countryPill: {
    flexDirection: 'row', alignItems: 'center',
  },
  // The flag circle's own diameter (24) is flush with the card's height — same center point
  // and radius as the card's rounded-left-cap curve, so it exactly fills that corner with no
  // gap. The card's true corner curve is only a semicircle (it goes flat past x=12, since
  // corner radius = height/2) — the flag being a full circle covers that flat region too, so
  // countryPillFlagRing* below redraws the border on top: a clipped left semicircle for the
  // true rounded cap, plus two straight bars for the flat stretch the flag also covers,
  // instead of one full circular ring (which would dip into the interior past x=12).
  countryPillCircle: {
    position: 'absolute', left: 0,
    width: 24, height: 24, borderRadius: 12,
    backgroundColor: '#fff',
    alignItems: 'center', justifyContent: 'center',
    shadowColor: '#000', shadowOpacity: 0.22, shadowRadius: 5,
    shadowOffset: { width: -3, height: 1 }, elevation: 6,
  },
  countryPillFlagClip: {
    width: 22, height: 22, borderRadius: 11,  // 1px white margin around the flag photo
    overflow: 'hidden',
  },
  countryPillFlagImg: { width: 22, height: 22 },
  countryPillFlagRingClip: {
    position: 'absolute', top: 0, left: 0,
    width: 12, height: 24, overflow: 'hidden',
  },
  countryPillFlagRingCircle: {
    width: 24, height: 24, borderRadius: 12,
    borderWidth: 1.5, borderColor: 'rgba(22,163,74,0.85)',
  },
  countryPillFlagRingBarTop: {
    position: 'absolute', top: 0, left: 12,
    width: 12, height: 1.5, backgroundColor: 'rgba(22,163,74,0.85)',
  },
  countryPillFlagRingBarBottom: {
    position: 'absolute', bottom: 0, left: 12,
    width: 12, height: 1.5, backgroundColor: 'rgba(22,163,74,0.85)',
  },

  countryPillBadge: {
    position: 'absolute', bottom: -4, right: -1,
    minWidth: 14, height: 14, borderRadius: 7,  // 20% smaller than the original 17
    backgroundColor: '#059669',
    alignItems: 'center', justifyContent: 'center',
    paddingHorizontal: 3,
  },
  countryPillBadgeTxt: { fontSize: 9, fontWeight: '700', color: '#fff' },
  // Fixed height:24 (matching the flag circle's 24px slot exactly) so the card's own
  // rounded-left corner is centered at the same point as the flag circle above — the two
  // curves become concentric instead of offset, which is what makes the border seamless.
  countryPillCard: {
    backgroundColor: '#fff',
    borderRadius: 12, height: 24,
    justifyContent: 'center',
    paddingLeft: 26, paddingRight: 6,  // 26 = 24px flag slot + 2px breathing room before text
    shadowColor: '#000', shadowOpacity: 0.22, shadowRadius: 6,
    shadowOffset: { width: 0, height: 3 }, elevation: 6,
  },
  countryPillCardGlow: {
    borderWidth: 1.5, borderColor: 'rgba(22,163,74,0.85)',
    shadowColor: '#16A34A', shadowOpacity: 0.45, shadowRadius: 5,
    shadowOffset: { width: 3, height: 0 },
  },
  countryPillCircleGlow: {
    shadowColor: '#16A34A', shadowOpacity: 0.45, shadowRadius: 5,
    shadowOffset: { width: -3, height: 0 },
  },
  // Selected but unvisited: the same split glow as above, white (the gray border comes from countryPillCardBorderGray).
  countryPillCardGlowWhite: {
    shadowColor: '#FFFFFF', shadowOpacity: 0.6, shadowRadius: 5,
    shadowOffset: { width: 3, height: 0 },
  },
  countryPillCircleGlowWhite: {
    shadowColor: '#FFFFFF', shadowOpacity: 0.6, shadowRadius: 5,
    shadowOffset: { width: -3, height: 0 },
  },
  // Same border color as countryPillCardGlow, minus the shadow — used for every OTHER
  // visited country's pill, always (the selected country keeps the full glow above instead).
  countryPillCardBorder: { borderWidth: 1.5, borderColor: 'rgba(22,163,74,0.85)' },
  // Unvisited and selected: the same border and flag ring as a visited pill, in a light gray.
  countryPillCardBorderGray: { borderWidth: 1.5, borderColor: 'rgba(188,193,202,0.95)' },
  countryPillFlagRingCirclePlain: {
    width: 24, height: 24, borderRadius: 12,
    borderWidth: 1.5, borderColor: 'rgba(188,193,202,0.95)',
  },
  countryPillFlagRingBarTopPlain: {
    position: 'absolute', top: 0, left: 12,
    width: 12, height: 1.5, backgroundColor: 'rgba(188,193,202,0.95)',
  },
  countryPillFlagRingBarBottomPlain: {
    position: 'absolute', bottom: 0, left: 12,
    width: 12, height: 1.5, backgroundColor: 'rgba(188,193,202,0.95)',
  },
  // No width cap: a country's name always shows in full (a 90 pt cap cut "Papua New Guinea" to "Papua New Gu…").
  countryPillName: { fontSize: 11, fontWeight: '600', color: '#111827' },



  // Detached state chip ("Return to …")


  // Teardrop spot pin: rounded bubble atop a downward triangle whose tip marks the coordinate.
  // A bit more shadow than before (radius 4→6, opacity 0.22→0.28) so a white unvisited pin —
  // which no longer has a colored ring to separate it from a light basemap — still stands out.
  spotPinWrap: {
    alignItems: 'center',
    shadowColor: '#000', shadowOpacity: 0.28, shadowRadius: 6,
    shadowOffset: { width: 0, height: 2 }, elevation: 5,
  },
  // Size/border-radius/border-color are all resolved per-pin (visited/selected) and passed
  // inline — see SpotPin.
  // Selection is shown by shadow alone (the pin keeps its size): a deeper, longer drop shadow under the pin, and a blue glow around it.
  spotPinWrapSelected: {
    shadowColor: '#000', shadowOpacity: 0.3, shadowRadius: 8,
    shadowOffset: { width: 0, height: 4 }, elevation: 6,
  },
  spotPinGlow: { alignItems: 'center' },
  spotPinGlowOn: {
    shadowColor: '#2F6BFF', shadowOpacity: 0.4, shadowRadius: 7,
    shadowOffset: { width: 0, height: 0 },
  },
  spotPinBubble: {
    backgroundColor: 'white', borderWidth: 2,
    alignItems: 'center', justifyContent: 'center',
  },
  // Clips the fetched photo to the bubble's own round shape, inset by the border.
  spotPinImgClip: { overflow: 'hidden', alignItems: 'center', justifyContent: 'center', backgroundColor: PIN_PLACEHOLDER_COLOR },
  // Row holding [label, pin] as normal flex siblings inside SpotMarker's one MarkerView —
  // see SpotMarker's own comment for why this replaced two earlier, more fragile attempts.
  // paddingBottom: the native pin image (SpotPhotoImages) keeps a 2 pt margin below its tip, so its tip sits 2 pt above the
  // coordinate; the selected marker matches it, or the pin shifts 2 pt each time it is selected or let go.
  spotMarkerRow: { flexDirection: 'row', alignItems: 'center', columnGap: SPOT_LABEL_GAP, paddingBottom: 2 },
  spotPinLabelWrap: { position: 'absolute' },
  spotPinLabel: {
    fontSize: 12, lineHeight: SPOT_LABEL_LINE_H, fontWeight: '700', color: '#111827',
  },
  // Absolute white copies offset ±0.75px in each diagonal — halo trace, same trick as
  // DestPin's labelOutline (inverted colors: dark text needs a light halo here, not vice
  // versa, since this label sits directly over the map rather than inside a solid pin).
  spotPinLabelOutline: {
    position: 'absolute', top: 0, left: 0, right: 0,
    color: 'white',
  },

// Search bar
  // right:72 (was 60) leaves a bit more breathing room before the layers pill.
  searchWrap: { position: 'absolute', left: 12, right: 72, zIndex: 20 },
  // Row wrapping the search bar itself + the focused-only close button beside it — the bar
  // uses flex:1 so it fills whatever width searchWrap leaves it, shrinking automatically
  // when the close button appears rather than needing separate manual width math.
  searchRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  searchBar: {
    flexDirection: 'row', alignItems: 'center', gap: 8,
    height: MAP_PILL_BTN, // matches the layers pill's own closed height
    backgroundColor: 'white', borderRadius: MAP_PILL_BTN / 2,
    paddingHorizontal: 14,
    shadowColor: '#000', shadowOpacity: 0.1, shadowRadius: 8, elevation: 5,
  },
  searchBarFlex: { flex: 1 },
  // Gray on the focused state's white backdrop (matching the Explore sheet's own bar).
  searchBarFocused: { backgroundColor: '#E5E7EB' },
  searchInput: { flex: 1, fontSize: 14, color: '#111827', padding: 0 },
  searchCloseBtn: {
    width: MAP_PILL_BTN, height: MAP_PILL_BTN, borderRadius: MAP_PILL_BTN / 2,
    backgroundColor: 'white',
    alignItems: 'center', justifyContent: 'center',
    shadowColor: '#000', shadowOpacity: 0.1, shadowRadius: 8, elevation: 5,
  },
  // Search results
  searchResultsList: {
    marginTop: 8, backgroundColor: 'white', borderRadius: 16,
    overflow: 'hidden',
    shadowColor: '#000', shadowOpacity: 0.14, shadowRadius: 14, elevation: 8,
  },

  // Breadcrumb pill
  breadcrumbBar: {
    position: 'absolute', left: 0, right: 0, zIndex: 20, alignItems: 'center',
    // Side margin: a long name stops short of the screen edges and ends in "..." (see breadcrumbPillWhite / the text).
    paddingHorizontal: 12,
  },
  breadcrumbPillBlack: {
    maxWidth: '100%',
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: 16, paddingTop: 9, paddingBottom: 9,
    // No background of its own: it is drawn by two crumbBlackBg capsules (see countryCrumbLeft), and the shadow follows them.
    shadowColor: '#000', shadowOpacity: 0.25, shadowRadius: 12,
    shadowOffset: { width: 0, height: 3 }, elevation: 6,
  },
  breadcrumbPillRow: { flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 1, minWidth: 0 },
  // A breadcrumb's return arrow: its 20 pt slot and 6 pt gap before the name.
  crumbArrow: { width: 20, marginRight: 6, alignItems: 'center', justifyContent: 'center' },
  // The capsules a breadcrumb pill's background is drawn from (two per shape, each riding with one side; see destCrumbLeft).
  crumbWhiteBg: { position: 'absolute', top: 0, bottom: 0, left: 0, right: 0, backgroundColor: 'white', borderRadius: 100 },
  crumbBlackBg: { position: 'absolute', top: 0, bottom: 0, left: 0, right: 0, backgroundColor: '#111827', borderRadius: 100 },

  breadcrumbDestRow: {
    flexDirection: 'row', alignItems: 'flex-start', gap: 6,
  },
  breadcrumbPillWhite: {
    flexDirection: 'row', alignItems: 'center',
    // No background of its own: two crumbWhiteBg capsules (see destCrumbLeft), and the shadow follows them.
    paddingHorizontal: 4, paddingVertical: 3,
    height: 40, maxWidth: '100%',
    shadowColor: '#000', shadowOpacity: 0.14, shadowRadius: 12,
    shadowOffset: { width: 0, height: 3 }, elevation: 5,
  },
  breadcrumbSegmentInactive: {
    flexShrink: 0,
    flexDirection: 'row', alignItems: 'center', gap: 5,
    paddingHorizontal: 10, paddingVertical: 4,
  },
  breadcrumbSegmentActive: {
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: 16, alignSelf: 'stretch',   // its black is two crumbBlackBg capsules
    flexShrink: 1, minWidth: 0,   // takes the squeeze when the name is long: the name's text truncates, the arrow keeps its room
  },
  breadcrumbIcon:    { fontSize: 14 },
  bcFlagCircle: {
    width: 22, height: 22, borderRadius: 11,
    backgroundColor: '#fff',
    alignItems: 'center', justifyContent: 'center',
  },
  bcFlagClip: {
    width: 19, height: 19, borderRadius: 9.5,
    overflow: 'hidden',
  },
  bcFlagImg: { width: 19, height: 19 },
  breadcrumbTxtDark: { fontSize: 13, fontWeight: '500', color: '#111827' },
  breadcrumbTxtLight:{ fontSize: 13, fontWeight: '600', color: 'white', flexShrink: 1 },
  breadcrumbSep:     { fontSize: 13, color: '#9CA3AF' },

  // Back pill
  // zIndex must clear the sheets' backdrop/shadow layers (up to 210) or the pill renders
  // dimmed underneath the sheet's drop shadow instead of cleanly above it.
  upPillWrap: { position: 'absolute', left: 12, bottom: 0, zIndex: 220, elevation: 220 },
  upPill: {
    flexDirection: 'row', alignItems: 'center', gap: 4,
    backgroundColor: 'rgba(255,255,255,0.97)', borderRadius: 22,
    paddingHorizontal: 12, paddingVertical: 9,
    shadowColor: '#000', shadowOpacity: 0.14, shadowRadius: 10,
    shadowOffset: { width: 0, height: 3 }, elevation: 6,
  },
  // Full-screen's collapse arrow — a solid white circle behind the icon (no shadow, unlike the regular pill).
  // The back pill and the X side by side at half-screen and peek, both 36 pt tall.
  upPillRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  // The outgoing sheet's "← Parent" label, over the live one's place beside the X (only one ever shows: BackPillLabel).
  upPillLeavingLabel: { position: 'absolute', left: 0, top: 0 },
  upPillFixed: { height: 36, paddingVertical: 0 },
  upPillRound: { width: 36, paddingHorizontal: 0, justifyContent: 'center' },
  upPillIcon: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, alignItems: 'center', justifyContent: 'center' },
  upPillArrow: { fontSize: 13, color: '#374151', fontWeight: '700' },
  upPillTxt:   { fontSize: 13, fontWeight: '600', color: '#111827' },

  // Map type button + dropdown
  mapTypeWrap: { position: 'absolute', right: 12, zIndex: 20, alignItems: 'flex-end' },
  // The single continuous capsule (see mapPillStyle) — fixed width/borderRadius throughout,
  // only its height animates, so it reads as one shape growing, not a button plus a
  // separate box appearing below it.
  mapPill: {
    width: MAP_PILL_BTN,
    borderRadius: MAP_PILL_BTN / 2,
    backgroundColor: 'white',
    overflow: 'hidden',
    shadowColor: '#000', shadowOpacity: 0.12, shadowRadius: 10, elevation: 6,
  },
  mapPillBtn: {
    width: MAP_PILL_BTN, height: MAP_PILL_BTN,
    alignItems: 'center', justifyContent: 'center',
  },
  mapPillDivider: { height: MAP_PILL_DIVIDER_H, backgroundColor: '#E5E7EB', marginHorizontal: 8 },
  mapPillOption: {
    width: MAP_PILL_BTN, height: MAP_PILL_OPTION_H,
    alignItems: 'center', justifyContent: 'center',
  },
  mapPillOptionActive: { backgroundColor: '#EEF2FF' },
  mapPillSwatch: {
    width: 26, height: 26, borderRadius: 6, overflow: 'hidden',
    borderWidth: 1, borderColor: '#E5E7EB',
  },
  mapPillSwatchActive: { borderColor: '#6366F1', borderWidth: 1.5 },
  mapPillOptionDivider: { height: MAP_PILL_DIVIDER_H, backgroundColor: '#E5E7EB', marginHorizontal: 8 },
  mapPillOptionCheck: {
    position: 'absolute', top: 3, right: 3,
    width: 14, height: 14, borderRadius: 7,
    backgroundColor: '#6366F1',
    alignItems: 'center', justifyContent: 'center',
    borderWidth: 1.5, borderColor: 'white',
  },
});
