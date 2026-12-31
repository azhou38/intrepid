import React, { useRef, useState, useMemo, useCallback, useEffect, useLayoutEffect, useSyncExternalStore, memo } from 'react';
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
import DestinationSheet from '../components/Map/DestinationSheet';
import CircleFlag from '../components/CircleFlag';
import PinPhoto from '../components/Map/PinPhoto';
import { VisitToastHost } from '../components/Map/VisitToast';
import { photoSubject } from '../utils/subjectCrop';
import { probeStart, pp } from '../utils/pinProbe';   // TEMP probe
import { computeSearchResults, SEARCH_PLACEHOLDER, computeSuggestions, SearchResultRows, toRecentSearch, type SearchResult } from '../components/Map/SearchResults';
import CountrySheet, { COUNTRY_MOUNT_SLIDE_DELAY_MS } from '../components/Map/CountrySheet';
import ExploreSheet from '../components/Map/ExploreSheet';
import { pumpTimeouts } from '../utils/pumpedTimeout';
import { thumbCache, photoCache, fetchWikiThumbnail, prefetchWikiThumbnail, HEADER_PX } from '../utils/photoCache';
import DestPinImages, { DEST_PIN_SIZE, destPinImageName, type DestPinImageSpec } from '../components/Map/DestPinImages';

const VISITED_COLOR  = '#10B981';
const EXPLORE_COLOR  = '#6366F1';

// Pin-plan look-ahead while the camera zooms out (see planZoom / zoomOutLead).
const PLAN_LAG_SEC = 0.6;         // assumed delay between a camera frame and the render that reacts to it
const PLAN_LEAD_MAX_ZOOM = 4;     // cap on the predicted outward travel
// Destination photo pins are a native Mapbox SymbolLayer (destPhotoSymbols): Mapbox resolves pin-vs-pin and name
// collisions itself on every rendered frame and fades symbols in and out, so pins never pile up while zooming (the
// JS plan only decides which destinations are eligible for a photo at all). false falls back to the old MarkerView pins.
const NATIVE_DEST_PINS = true;
const PIN_SIZE        = 41;  // 10% larger than 37 (which was 20% smaller than the original 46)
const PIN_BORDER      = 2;
// Disc colour a destination pin shows until its photo has loaded and faded in over it. Light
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

function DestPin({ dest, isVisited, isSelected, pinState, hideLabel = false }: {
  dest: Destination;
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
// across CountrySheet/DestinationSheet/ExploreSheet for their own pillOffsetSV math.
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

// Whether the camera (centre lat/lng, span latDelta × lngDelta) has panned away from a destination's home view. Shared by the unthrottled camera-changed path and the showDestReturnPrompt memo, so they agree.
function destPannedAway(
  lat: number, lng: number, latDelta: number, lngDelta: number,
  home: { latitude: number; longitude: number; latitudeDelta: number; longitudeDelta: number },
): boolean {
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

// The selected pin's halo in a tier: shown, hidden and faded exactly as that tier's pins are (destTierStyle), at
// `strength` of the pins' opacity. In satellite view it is SATELLITE_HALO_STRENGTH: the imagery makes it stand out more.
// A zoom expression can't be wrapped in a multiplication (Mapbox wants ['zoom'] at the top), so the scale goes into its
// output stops instead.
const SATELLITE_HALO_STRENGTH = 0.7;
const scaleOpacity = (v: any, k: number): any =>
  typeof v === 'number' ? v * k
    : Array.isArray(v) && v[0] === 'interpolate' ? [...v.slice(0, 3), ...v.slice(3).map((x: any, i: number) => (i % 2 ? x * k : x))]
    : v;
const haloTierStyleCache = new Map<string, any>();
const haloTierStyle = (tier: string, on: boolean, strength = 1) => {
  const key = `${tier}|${on ? 1 : 0}|${strength}`;
  let st = haloTierStyleCache.get(key);
  if (!st) {
    const pin = destTierStyle(tier, on);
    st = { ...SELECTED_HALO_STYLE, iconOpacity: scaleOpacity(pin.iconOpacity, strength), iconOpacityTransition: pin.iconOpacityTransition };
    haloTierStyleCache.set(key, st);
  }
  return st;
};

// Hiding the selected pin's halo the moment X or the back pill is pressed. It is its own tiny store, read only by
// SelectedHaloLayers, so hiding it re-renders that component alone: state in MapScreen re-rendered the whole map screen at
// the tap, in the middle of the sheet's slide-off, which made the slide stutter.
let haloHiddenFor: string | null = null;
const haloListeners = new Set<() => void>();
const setHaloHiddenFor = (id: string | null) => {
  if (haloHiddenFor === id) return;
  haloHiddenFor = id;
  haloListeners.forEach(f => f());
};
const subscribeHalo = (f: () => void) => { haloListeners.add(f); return () => { haloListeners.delete(f); }; };
const getHaloHiddenFor = () => haloHiddenFor;

// The selected pin's halo layers, one per tier (haloTierStyle), inside the destination pins' ShapeSource, which hands
// every child its `sourceID`; passed on here to each layer.
const SelectedHaloLayers = memo(function SelectedHaloLayers({ sourceID, destId, layers }: {
  sourceID?: string; destId: string; layers: { tier: string; style: any }[];
}) {
  const hiddenFor = useSyncExternalStore(subscribeHalo, getHaloHiddenFor);
  const id = destId && destId !== hiddenFor ? destId : '';
  return (
    <>
      {layers.map(({ tier, style }, i) => (
        <MapboxGL.SymbolLayer
          key={`halo-${tier || 'ungated'}`}
          id={`destSelectedHalo-${tier || 'ungated'}`}
          sourceID={sourceID}
          aboveLayerID={i === 0 ? 'destStampCircles' : `destSelectedHalo-${layers[i - 1].tier || 'ungated'}`}
          filter={['all', ['==', ['get', 'tier'], tier], ['==', ['get', 'id'], id], ['!=', ['get', 'img'], '']] as any}
          style={style}
        />
      ))}
    </>
  );
});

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
// The selected destination's pin gets a halo behind it: a white glow, or for a visited destination a glow in the
// visited ring's green (the pin feature's `vis`), both fading out from the pin's edge. It is a symbol in the pins' own source rather than a circle layer: Mapbox re-tiles a source as the
// camera zooms, and a circle vanished for a frame or two while the new tiles came in, so the halo flickered on every
// zoom-out; symbols are carried across tiles like the pins themselves. The images (assets/map/selected-halo*.png) are
// drawn at 3x, 37.5 pt in radius (17 pt beyond the pin), with their strength baked in.
const SELECTED_HALO_IMAGES = {
  selectedDestHalo: require('../../assets/map/selected-halo.png'),
  selectedDestHaloVisited: require('../../assets/map/selected-halo-visited.png'),
};
const SELECTED_HALO_STYLE: any = {
  iconImage: ['case', ['==', ['get', 'vis'], 1], 'selectedDestHaloVisited', 'selectedDestHalo'],
  iconSize: 1 / 3,
  iconAllowOverlap: true,
  iconIgnorePlacement: true,
  iconPitchAlignment: 'viewport',
};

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
  return Math.min(rz, cz, d.countryCode === selCC ? selCountryZoom : Infinity) - DEST_PHOTO_EARLY;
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
const BACK_CAMERA_DELAY_MS = 220;   // see beginBackPlan's safety margin for the "← Country" zoom-out
const SHEET_SLIDE_IN_MS = 340;   // the sheets' slide-in (40 ms start delay + 280 ms) plus a frame; see afterSheetSlideIn
const COUNTRY_BACK_SLIDE_MS = 400;
const COUNTRY_BACK_ZOOM_MS = 700;    // "← Country": the zoom-out, from the tap (startCountryBackZoom)   // "← Country": the country sheet's slide-in, a little slower than the usual 280 ms
const CAMERA_AFTER_PINS_MIN_MS = 80;    // see runCameraAfterPins: an idle sooner than this predates the new pin data
const CAMERA_AFTER_PINS_MAX_MS = 400;
const COUNTRY_ZOOM_ESTIMATE_MARGIN = 0.45;   // see countryTargetZoom
const ZOOM_IN_TIER_MAX_MS = 2500;   // zoomInTierRef's safety net, if no idle ends it
const ZOOM_IN_TIER_MIN_MS = 300;    // an idle sooner than this after the tap comes before its flight   // its safety net: the camera goes anyway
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
function cachedDestPlan(planCountry: { countryCode: string } | null, planDest: Destination | null,
                        visits: { isDestVisited: (id: string) => boolean }) {
  if (destPlanCacheVisits !== visits) { DEST_PLAN_CACHE.clear(); destPlanCacheVisits = visits; }
  const key = `${planCountry?.countryCode ?? ''}|${planDest?.id ?? ''}`;
  let plan = DEST_PLAN_CACHE.get(key);
  if (!plan) {
    plan = planDestPhotos(planCountry, planDest, id => visits.isDestVisited(id));
    DEST_PLAN_CACHE.set(key, plan);
    if (DEST_PLAN_CACHE.size > 16) DEST_PLAN_CACHE.delete(DEST_PLAN_CACHE.keys().next().value!);
  }
  return plan;
}

// The destination photo plan (see destPhotoPlan in MapScreen): a pure function of the selection context and visits.
function planDestPhotos(planCountry: { countryCode: string } | null, planDest: Destination | null, isDestVisited: (id: string) => boolean) {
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
  // The selected destination's pin and name show at every zoom, so zooming out keeps it on the map.
  const forceDest = planDest;
  // Likewise the selected country's head start (its pins eligible from its own view).
  const selCC = planCountry?.countryCode ?? planDest?.countryCode;
  const selCountryZoom = selCC ? zoomForPanLatDelta(getCountryStampThreshold(selCC)) : Infinity;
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
    // showing at this zoom.
    const pinTaken: Box[] = [...pins.map(pinBox), ...names.map(nameBox)];
    for (const p of pillsByStep[i]) {
      const u = unit(p.longitude, p.latitude), x = u.x * scale, y = u.y * scale;
      pinTaken.push({ l: x - 75, r: x + 75, t: y - 42, b: y + 42 });
    }
    for (const d of ordered) {
      if (pinAt.has(d.id)) continue;
      if (forceDest?.id === d.id) { pinAt.set(d.id, -1); pins.push(d.id); pinTaken.push(pinBox(d.id)); continue; }
      if (destEligibleZoom(d, isDestVisited(d.id), selCC, selCountryZoom) > z + ZOOM_EPSILON) continue;
      const box = pinBox(d.id);
      if (pinTaken.some(t => hit(t, box))) continue;
      if (underLaterPill(d.id, i, pinOff)) continue;
      pinAt.set(d.id, i); pins.push(d.id); pinTaken.push(box);
    }
    // Then the names of placed pins, in the same order, clear of every pin and every name already shown.
    const nameTaken: Box[] = [...pins.map(pinBox), ...names.map(nameBox)];
    for (const d of ordered) {
      if (!pinAt.has(d.id) || nameAt.has(d.id)) continue;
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
  // Visited status for every destination/country, derived from what's logged (utils/visitStatus).
  const visitIndex        = useVisitIndex();
  const recentSearches    = useStore(s => s.recentSearches);
  const addRecentSearch   = useStore(s => s.addRecentSearch);
  const clearRecentSearches = useStore(s => s.clearRecentSearches);
  const removeRecentSearch  = useStore(s => s.removeRecentSearch);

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
  // The halo the X or the back pill took away at the tap (setHaloHiddenFor, handleCloseToMap / handleUpNav) comes back
  // once nothing is selected, so opening that destination again shows it.
  useEffect(() => { if (!selectedDest) setHaloHiddenFor(null); }, [selectedDest]);
  // Exact distance from the screen bottom to the top of the destination compact card,
  // reported live by DestinationSheet once it measures itself — lets the back-nav pill
  // reproduce the same real gap above it, rather than guessing a fixed offset that drifts
  // from whatever that card actually renders at.
  const [destCardTop,     setDestCardTop    ] = useState(164 + (Platform.OS === 'ios' ? 88 : 64));
  // A Reanimated shared value (not core Animated) — the open sheet
  // write to it directly and continuously (DestinationSheet from its own UI-thread reaction,
  // SpotSheet from a core-Animated listener since its slideAnim isn't a Reanimated value)
  // while open, so the pill glides in lockstep with whichever sheet is currently driving it.
  const upPillBottomSV = useSharedValue(insets.bottom + 90);
  // How far the open destination sheet is toward full screen (0 at half-screen or below, 1 at full), written on the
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
  // 1 whenever the open sheet — country or destination — is sitting at half-screen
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
  const upPillWrapStyle = useAnimatedStyle(() => ({ transform: [{ translateY: -upPillBottomSV.value }], opacity: pillHandoverSV.value }));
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
  // Records HOW the current destination was entered, so the back pill can return the
  // user to whatever context actually opened it instead of always climbing the hierarchy:
  //  · 'country'/'destination' — normal drill-down; back goes up one level (classic).
  //  · 'map'    — tapped a pin with no parent selected (free-zoomed); back just deselects
  //               and restores the pre-tap camera. No fabricated intermediate levels.
  //  · 'search' — jumped via search; back restores the pre-jump camera and view.
  // Lateral moves (carousel swipes) deliberately never touch these — browsing within a
  // level accumulates no "back debt."
  const [destOrigin, setDestOrigin] = useState<'country' | 'map' | 'search'>('country');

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
  // Mirrors whichever of CountrySheet/DestinationSheet is currently open, via their shared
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
  // The country and destination sheets peek on the UI thread from this (see their peekSV): bumping the state above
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
  // A press on a pin, pill or the back pill that is really part of a pinch — a finger of the pinch lifting over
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
  const [frozenCrumb, setFrozenCrumb] = useState<{ name: string; country: string; countryCode: string; countryOnly?: boolean } | null>(null);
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
  const hasBreadcrumb = !!(selectedCountry || selectedDest);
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
    if (!selectedDest || !destHomeRegion || suppressDestReturnPromptRef.current) return false;
    const zoomedOut = camZoom < destHomeZoomRef.current - DEST_ZOOMED_OUT_LEVELS;
    return zoomedOut || destPannedAway(region.latitude, region.longitude, region.latitudeDelta, region.longitudeDelta, destHomeRegion);
  }, [selectedDest, destHomeRegion, region, camZoom]);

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
  // LOOK-AHEAD while a close zooms out. Closing a destination/country flies the camera to a known, wider view
  // over ~600ms, but everything planned from `camZoom` only learns about that zoom as the (heavy) per-frame renders
  // catch up — in practice after the animation had finished. So the pins the wider view won't have stayed on screen,
  // piled on top of each other, then faded out once the camera had settled. For the duration of the move, photo-pin /
  // spot / rank planning therefore reads the TARGET zoom (planZoom) instead: the pins that don't belong there start
  // their (native-driven) fade on the very first frame and are mostly gone by the time the map is crowded. Cleared on
  // the first idle, a user gesture, a new selection, or a safety timer — see beginClosePlan / releaseHeldSelection.
  // Country pills deliberately keep the live zoom: they belong to the wider view and would otherwise pop in over a
  // still zoomed-in map.
  const planZoomTargetRef = useRef<number | null>(null);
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
  if (planLandedRef.current && !sameNavSel(planLandedRef.current, { country: selectedCountry?.countryCode ?? null, dest: selectedDest?.id ?? null })) {
    planLandedRef.current = null;
    planWithSelRef.current = false;
    planHoldRef.current = false;
    planZoomTargetRef.current = null;
  }
  if ((selectedCountry || selectedDest) && !planWithSelRef.current) { planZoomTargetRef.current = null; planHoldRef.current = false; }
  let planZoomTarget = planZoomTargetRef.current;
  // A close only ever zooms OUT to its target, so once the camera has reached it, or is zooming in, the close is over:
  // drop the target here rather than trusting the idle event, gesture or timer to clear it.
  const lastCamZoomRef = useRef(camZoom);
  {
    const zoomingIn = camZoom > lastCamZoomRef.current + 0.01;
    lastCamZoomRef.current = camZoom;
    const arrived = (t: number | null) => t !== null && (camZoom <= t + 0.05 || zoomingIn);
    // A back tap's plan (planWithSelRef) is not ended here: its fly-to can pass the target and come back in, and the
    // country target is an estimate the camera may not reach exactly, either of which ended it mid-flight and let the
    // destination photo pins bunch up on the way out. It ends at the map idle instead (see releaseBackPlan).
    if (!planHoldRef.current && arrived(planZoomTargetRef.current)) { planZoomTargetRef.current = null; planZoomTarget = null; }
  }
  const closeTarget = planZoomTargetRef.current;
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
  const handoffZoom = backPlan ? closeTarget! : closeTarget !== null ? Math.min(camZoom, closeTarget) : camZoom;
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
    if (destTierOnRef.current.get(tier) !== on) pp(`tier '${tier}' -> ${on} (gate ${destGateZooms()[tier]?.toFixed(3)}, tierZoom ${tierZoom.toFixed(3)}, camZoom ${camZoom.toFixed(3)})`);   // TEMP probe
    destTierOnRef.current.set(tier, on);
    return on;
  };
  // While a close is under way, pins that leave fade out quickly (see FadePin) instead of lingering.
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
      const inSelectedCountry = selectedCountry?.country === d.country || selectedDest?.country === d.country;
      const isSelected = selectedDest?.id === d.id;
      // Eligible if: it's the selected destination; or in the selected country (always shown);
      // or within the current rank tier (or saved, which is always shown); or a rank-1 anchor
      // worldwide while drilled into a country/destination (so every country pill can form).
      // gateRank: also eligible from the moment its photo pin joins the layer, transparent, ahead of its gate.
      const rankOk = d.rank <= visibleRank || Math.max(1, d.rank - (saved ? 1 : 0)) <= gateRank || saved;
      const anchorRank1 = (selectedCountry || selectedDest) && d.rank === 1;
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
  }, [visibleRank, gateRank, visitIndex, selectedCountry, selectedDest, insideCountries]);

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
    const now: NavSel = { country: selectedCountry?.countryCode ?? null, dest: selectedDest?.id ?? null };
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
  const releaseBackPlan = useCallback(() => {
    if (xClosePendingRef.current) return;
    planLandedRef.current = null;
    if (planWithSelRef.current) {   // a back tap's plan (see beginBackPlan) ends with the move too
      planWithSelRef.current = false;
      planHoldRef.current = false;
      planZoomTargetRef.current = null;
      if (planZoomTimerRef.current) { clearTimeout(planZoomTimerRef.current); planZoomTimerRef.current = null; }
      setHeldSelTick(t => t + 1);
    }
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
    // The selected destination's own pin always wins space (it persists at any zoom out to its default view).
    const destPx = planDest
      ? mercatorPx(planDest.coordinates.longitude, planDest.coordinates.latitude, pxPerDegLng)
      : null;
    for (const c of ordered) {
      const p = mercatorPx(c.longitude, c.latitude, pxPerDegLng);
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
  }, [savedDestinations, visitIndex, planCountry, planDest, planLngDelta, pillTargetLngDelta]);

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
  // far and the country pills showing at that zoom. Zooming in only spreads pins apart, so a pin placed
  // at one zoom still fits at every closer one: a photo pin (and its name) that shows zoomed out persists zooming in, and
  // zooming back out removes pins in exactly the reverse order. Nothing in it depends on where the camera is, so panning
  // never changes which pins show. It is recomputed only when the selection or the visited set changes.
  const destPhotoPlan = useMemo(() => cachedDestPlan(planCountry, planDest, visitIndex),
    [planCountry, planDest, visitIndex]);
  // Prewarm: once a destination sheet has settled, plan the context its back pill lands on (the destination's
  // country) off the transition, so the
  // swap's render finds it in the cache. A plain timer: the map always has an animation registered, so
  // InteractionManager's "after interactions" never comes.
  useEffect(() => {
    if (!selectedDest) return;
    const cc = selectedDest.countryCode;
    const t = setTimeout(() => { cachedDestPlan({ countryCode: cc }, null, visitIndex); }, 700);
    return () => clearTimeout(t);
  }, [selectedDest, visitIndex]);
  // The plan at the current zoom: photoIds show now. dataIds, the pin layers' data, is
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

  const lastStampRef = useRef<{ sig: string; value: GeoJSON.FeatureCollection<GeoJSON.Point> } | null>(null);
  const stampGeoJSON = useMemo(() => {
    const features: GeoJSON.Feature<GeoJSON.Point>[] = [];
    for (const dest of DESTINATIONS) {
      const saved = visitIndex.isDestVisited(dest.id);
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
  }, [savedDestinations, visitIndex, planCountry, planDest, activeStampTier]);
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

  // What the breadcrumb names as "where you are": the selected destination under its country.
  const crumb = ((): { name: string; country: string; countryCode: string; countryOnly?: boolean } | null => {
    return selectedDest ? { name: selectedDest.name, country: selectedDest.country, countryCode: selectedDest.countryCode } : null;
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
      ?? (c ? { name: '', country: c.country, countryCode: c.countryCode, countryOnly: true } : null));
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
      mapState, dest: selectedDest?.id ?? null,
      country: selectedCountry?.countryCode ?? null, searchFocused,
    }));
  }, [mapState, selectedDest, selectedCountry, searchFocused]);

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
  // sets the hold; the camera helpers below wait it out.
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
  // the camera flies there (see planZoomTargetRef), so an estimate is enough: a target the camera never quite reaches is
  // cleared by the map idle when it lands.
  // `side` says which way a miss is safe: a zoom-in's look-ahead must not overshoot (see the margin below).
  const countryTargetZoom = useCallback((cluster: CountryCluster, side: 'nearest' | 'under' = 'nearest'): number | null => {
    const mapViewH = mapViewHRef.current || (H - BOTTOM_TAB_H);
    const cached = countryCamCacheRef.current[`${cluster.countryCode}:topHalf`];
    if (cached && cached.mapH === mapViewH) return cached.zoom;
    const b = getCountryBounds(cluster.countryCode);
    if (!b) return null;
    const mercY = (lat: number) => Math.log(Math.tan(Math.PI / 4 + (lat * Math.PI) / 360));
    let lngSpan = b.ne.longitude - b.sw.longitude;
    let latSpan = mercY(b.ne.latitude) - mercY(b.sw.latitude);
    // The fit frames the country's outline when it has one (fitWindow's `points`), often well inside its box (Tonga, Fiji).
    const outline = getCountryOutline(cluster.countryCode);
    if (outline && outline.length > 1) {
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
      for (const [lng, lat] of outline) {
        x0 = Math.min(x0, lng); x1 = Math.max(x1, lng);
        const y = mercY(lat); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      }
      if (x1 - x0 <= lngSpan) lngSpan = x1 - x0;   // a wider span means the outline wraps the antimeridian: keep the box
      if (y1 - y0 <= latSpan) latSpan = y1 - y0;
    }
    lngSpan = Math.max(1e-6, lngSpan);
    latSpan = Math.max(1e-6, latSpan);
    const zLng = Math.log2((SCREEN_W_GLOBAL * 0.9 * 360) / (512 * lngSpan));
    // The same window fitCountryDefaultView frames 'topHalf' in: below the status bar down to the sheet's top. Sized as the
    // whole top half, the estimate overshot by ~0.25 zoom, so pins gated in between came on at the tap and went off at idle.
    const winH = Math.max(40, H / 2 - (insets.top + 8));
    const zLat = Math.log2((winH * 0.9 * 2 * Math.PI) / (512 * latSpan));
    // The fit itself measures on Mapbox's globe, which this flat estimate overshoots (Australia: 2.61 against a real 2.36).
    // For a zoom-in's look-ahead an overshoot is what hurts: pins gated between the two would come on at the tap and go
    // off again when the camera lands. Short of it is harmless (those pins come on mid-flight, as the camera passes
    // them), so 'under' pulls the estimate back by a margin wider than the globe's error.
    return Math.min(zLng, zLat) - (side === 'under' ? COUNTRY_ZOOM_ESTIMATE_MARGIN : 0);
  }, [insets.top]);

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

  // ── Close (X) zoom rule ─────────────────────────────────────────────────────
  // A bare-X close (a laterally-entered destination, or a country) animates the camera to
  // a target view (see each handler for what that is). If the user is already zoomed out further
  // than that target's zoom, the close leaves the camera exactly where it is instead — they chose
  // that wider view, and zooming back IN as part of closing something reads backwards. So each
  // such handler resolves its target zoom first and checks it here before moving. NOT applied to
  // the "‹ Parent" back buttons (a destination drilled into from its country): those navigate UP a level and always land on the parent's default view,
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
    // Kick off DestinationSheet's own hero-photo fetch right now, in parallel with the sheet's
    // slide-up/camera animation, instead of waiting for it to mount a render cycle later.
    prefetchWikiThumbnail(dest.id, photoCache, dest.name, HEADER_PX);
    setMapState('context');
    setZoomedIntoDestination(true);
    showBreadcrumb(true);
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
  }, [selectedCountry, showBreadcrumb, animateCamera, dropCountryIfForeign, setDestHomeToDefault, fadeCrumbForNewSelection]);

  const handleSheetExpand = useCallback(() => setMapState('sheet'), []);
  const handleCloseSheet = useCallback(() => {
    setMapState('context');
  }, []);


  // Shared by CountrySheet, DestinationSheet AND ExploreSheet (see its own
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
      latitude:     center?.latitude  ?? selectedDest!.coordinates.latitude,
      longitude:    center?.longitude ?? selectedDest!.coordinates.longitude,
      count:        dests.length,
      minRank:      Math.min(...dests.map(d => d.rank)),
      visitedCount: dests.filter(d => visitIndex.isDestVisited(d.id)).length,
    };
    // Only the camera moves: it flies out to the country's default view, and the selection, its sheet and the breadcrumb
    // all stay as they are (it used to open the country's sheet, closing the destination). The destination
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
  }, [crumb, selectedDest, visitIndex, countryTargetZoom, beginBackPlan, fitCountryDefaultView]);

  // Provenance back for a laterally-entered destination ('map'/'search' origin, i.e. the back
  // pill shows a bare X rather than "‹ Country"): tear down the whole selection stack, and
  // zoom out to the parent country's own default view — the same cluster-rebuilding
  // handleCloseDestinationSheetToCountry uses, just without actually selecting the country (no sheet reopens here).
  // opts.cameraStarted: the X close already started this camera move at the tap (see startXCloseCamera).
  const handleCloseDestinationToCountryView = useCallback((opts?: { cameraStarted?: boolean }) => {
    if (!selectedDest) return;
    const cameraStarted = (opts as { cameraStarted?: boolean } | undefined)?.cameraStarted === true;
    const dest = selectedDest;
    setMapState('world');
    setZoomedIntoDestination(false);
    showBreadcrumb(false);
    if (zoomTimerRef.current) { clearTimeout(zoomTimerRef.current); zoomTimerRef.current = null; }
    // Synchronous, same reasoning as handleCloseCountry.
    selectedDestRef.current = null;
    setSelectedDest(null);
    // Search (unlike a drilled-down entry) fabricates a selected country to key pin
    // eligibility while the destination is open — see handleSearchSelect. Left set, it makes
    // the country sheet reappear here (this path deliberately opens no sheet) with the
    // breadcrumb already hidden and the map's search bar visible but untouchable. Cleared
    // here; the Explore sheet remounts instead.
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
  }, [selectedDest, showBreadcrumb, fitDestinationDefaultView, isZoomedOutBeyond, releaseHeldSelection, beginClosePlan, destDefaultCamera]);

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
    if (!dest) return;
    const cluster = countryClusterOf(dest);
    const target = countryTargetZoom(cluster);
    // The pins plan for the country too (navTarget, a plan prewarmed while the destination's sheet was open), so the
    // destination's own pin, drawn at every zoom while it is selected, does not ride the zoom-out and fade after it.
    const from: NavSel = { country: selectedCountryRef.current?.countryCode ?? null, dest: dest.id };
    navTargetRef.current = { from, to: { country: cluster.countryCode, dest: null }, country: cluster, dest: null };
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
    const from: NavSel = { country: selectedCountryRef.current?.countryCode ?? null, dest: selectedDestRef.current?.id ?? null };
    setSheetOverride({ cluster });
    holdRegionForSlide(COUNTRY_MOUNT_SLIDE_DELAY_MS + COUNTRY_BACK_SLIDE_MS + 60);
    setTimeout(() => {
      setSheetOverride(null);
      // Only if nothing else was selected in between (a stale back must not undo a newer selection).
      if (!sameNavSel(from, { country: selectedCountryRef.current?.countryCode ?? null, dest: selectedDestRef.current?.id ?? null })) return;
      const to: NavSel = { country: cluster.countryCode, dest: null };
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
    releaseBackPlan();
    if (!selectedDest) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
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
  }, [selectedDest, fitDestinationDefaultView, setDestHomeToDefault, releaseBackPlan, isZoomedOutBeyond, destDefaultCamera]);

  // opts.cameraStarted: see handleCloseDestinationToCountryView.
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
    // country" rather than "reset the whole map", matching the destination X case's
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
  }, [showBreadcrumb, animateCamera, beginProgrammaticCameraMove, isZoomedOutBeyond, releaseHeldSelection, beginClosePlan, afterSheetSlideIn]);

  // `openPeeked` is for returning UP to a country from a destination via the breadcrumb: the
  // sheet opens in bottom-screen/peek instead of half-screen, and the map is framed for the
  // whole visible screen to match. The two must move together — see fitCountryDefaultView.
  const handleCountryPress = useCallback((
    cluster: CountryCluster,
    cameraMode: 'easeTo' | 'flyTo' = 'easeTo',
    openPeeked = false,
    opts?: { cameraStarted?: boolean },   // "← Country" started this move at the tap (see handleCloseDestinationSheetToCountry)
  ) => {
    probeStart(`country tap ${cluster.countryCode} camZoom=${camZoomRef.current.toFixed(3)}`);   // TEMP probe
    lastCountryPressRef.current = Date.now();
    selectedCountryRef.current = cluster;
    countryHomeRegionRef.current = null;
    setCountryHomeRegion(null);
    returnPromptProgress.value = 0; returnPromptVisibleRef.current = false;
    selectedDestRef.current = null;
    setSelectedDest(null);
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
      const target = openPeeked ? null : countryTargetZoom(cluster, 'under');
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
  const SHEET_EXIT_MS = 280;   // as DestinationSheet's own
  // The open sheet (destination or country) slides out on the UI thread (sheetExitSV) without a re-render here or in
  // the sheet, and the close runs when its slide has finished (onSheetExited) rather than after a timer. Bumping sheetExitSignal (state)
  // re-rendered the whole map screen and the sheet first, which delayed the slide by 240–370 ms after the X tap.
  const sheetExitSV = useSharedValue(0);
  const sheetKindRef = useRef<'country' | 'dest' | null>(null);
  const sheetExitActionRef = useRef<(() => void) | null>(null);
  const onSheetExited = useCallback(() => {
    const action = sheetExitActionRef.current;
    sheetExitActionRef.current = null;
    sheetExitingRef.current = false;
    action?.();
  }, []);
  // fromFull: slide the sheet off from full screen too.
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
    // Back up to the country's sheet: the destination's slides all the way off first, then the country's rises.
    if (destOrigin === 'country') {
      if (sheetExitingRef.current) return;
      startCountryBackZoom();
      closeWithSheetExit(() => handleCloseDestinationSheetToCountry(toCollapsed), true);
    } else handleCloseDestinationToCountryView();
  }, [destOrigin, handleCloseDestinationSheetToCountry, handleCloseDestinationToCountryView, closeWithSheetExit, startCountryBackZoom]);

  // The pills under the back/X row at half-screen and peek: "← Parent" always opens the parent's sheet (a destination's
  // country), however the user got here, and X always closes to the map.
  // The back pill: one level up. Going back OUT a level is sequential: the destination sheet slides all the way off first
  // (closeWithSheetExit), and only then is the country's sheet mounted, to rise from the bottom in its place.
  const handleUpNav = useCallback(() => {
    if (pressBlocked()) return;   // a pinch finger lifting over the pill is not a press
    if (sheetExitingRef.current) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    // Going out a level: the sheet slides all the way off, then the parent's rises.
    // The selected pin's halo goes at the tap, as with X (handleCloseToMap).
    // The sheet slides off on its own, and the camera's zoom-out (with its pin plan) starts when it has left, as the X
    // does (handleCloseToMap): run together, the flight shared the slide's frames and made it stutter.
    if (selectedDest) { setHaloHiddenFor(selectedDest.id); closeWithSheetExit(() => { startCountryBackZoom(); handleCloseDestinationSheetToCountry(); }, true); }
  }, [selectedDest, handleCloseDestinationSheetToCountry, closeWithSheetExit, startCountryBackZoom]);
  // The X pill: close to the map (the sheet slides off first, then the camera steps back; see the *View closes).
  // The zoom an X close will fly out to (the same rules as the close handlers), or null where the camera stays put.
  const xCloseTargetZoom = useCallback((): number | null => {
    const dest = selectedDestRef.current;
    if (dest) return isZoomedOutBeyond(latDeltaToZoom(getDestZoomDelta(dest)) * 0.5) ? null : destDefaultCamera(dest, 'full', 0.5).zoom;
    const cluster = selectedCountryRef.current;
    if (!cluster) return null;
    const cached = countryCamCacheRef.current[`${cluster.countryCode}:topHalf`];
    const z = cached && cached.mapH === (mapViewHRef.current || (H - BOTTOM_TAB_H)) ? cached.zoom / 2 : latDeltaToZoom(WORLD_HOME_LATDELTA);
    return isZoomedOutBeyond(z) ? null : z;
  }, [isZoomedOutBeyond, destDefaultCamera]);
  // The X close's camera move, started at the tap together with the sheet's slide-off (both run on the UI thread), the
  // same move each close handler makes when it runs on its own (handleCloseDestinationToCountryView, handleCloseCountry:
  // keep them in step). Returns whether a move started.
  const startXCloseCamera = useCallback((): boolean => {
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
    // The sheet starts sliding off first, before the pins are planned for the zoomed-out view and the camera starts
    // (beginBackPlan, startXCloseCamera, below): run after them, the slide began only once that work was done, a visible
    // beat after the tap. What runs when the slide has finished is set below (afterSlide); if the slide had nothing to do
    // (the sheet was full screen) it ran at once, and runs as soon as that is set.
    let afterSlide: (() => void) | null = null;
    let slid = false;
    const setAfterSlide = (f: () => void) => { afterSlide = f; if (slid) f(); };
    closeWithSheetExit(() => { slid = true; afterSlide?.(); });
    fadeCrumbForClose();
    // The selected pin's halo goes at the tap, not when the zoom-out lands and the selection clears.
    if (selectedDest) setHaloHiddenFor(selectedDest.id);
    const close = selectedDest ? handleCloseDestinationToCountryView
      : handleCloseCountry;
    // Where every X close lands: nothing selected. The pins plan for that from the tap (navTargetRef, at the target zoom
    // below), so they reach their final state while the sheet slides off and the camera moves, and nothing re-plans
    // when the close lands.
    const from: NavSel = { country: selectedCountryRef.current?.countryCode ?? null, dest: selectedDestRef.current?.id ?? null };
    navTargetRef.current = { from, to: { country: null, dest: null }, country: null, dest: null };
    if (!selectedDest) setHighlightClosingFor(selectedCountryRef.current);
    // The close runs when the sheet's slide has finished (its animation callback, not a timer). Should anything else have
    // been selected meanwhile, it is a stale close: it must not close the new selection.
    const stillFrom = () => sameNavSel(from, {
      country: selectedCountryRef.current?.countryCode ?? null, dest: selectedDestRef.current?.id ?? null,
    });
    const target = xCloseTargetZoom();
    if (target === null) {
      setHeldSelTick(t => t + 1);
      setAfterSlide(() => { if (stillFrom()) close(); });
      return;
    }
    // Nothing else runs while the sheet slides off: the pins' switch to the target view (beginBackPlan, a whole map-screen
    // render) and the camera's zoom-out start when the slide has finished, together with the close. Run at the tap, the
    // render's commit landed in the middle of the slide (a dropped frame, the sheet jumping for a frame) and the camera
    // flight shared its frames, which made it stutter, as it did the slide-in (afterSheetSlideIn).
    // From full-screen there is no slide: as before, the plan and camera start at once and the close runs after the plan's
    // own render.
    const fromFull = sheetSnapStateRef.current === 'full';
    const startOut = () => {
      beginBackPlan(target, SHEET_EXIT_MS + 1500);
      xClosePendingRef.current = true;
      setTimeout(() => { xClosePendingRef.current = false; }, SHEET_EXIT_MS + 1500);   // safety net, should the close never run
      return startXCloseCamera();
    };
    if (fromFull) {
      const cameraStarted = startOut();
      const run = () => { xClosePendingRef.current = false; if (stillFrom()) close({ cameraStarted }); };
      setAfterSlide(() => { afterCommitRef.current = run; });
    } else {
      setAfterSlide(() => {
        if (!stillFrom()) return;
        const cameraStarted = startOut();
        xClosePendingRef.current = false;
        close({ cameraStarted });
      });
    }
  }, [selectedDest, handleCloseDestinationToCountryView, handleCloseCountry, closeWithSheetExit, xCloseTargetZoom, beginBackPlan, startXCloseCamera, fadeCrumbForClose]);

  // Back pill, while the country/destination sheet is full-screen: instead of navigating up
  // a level, just collapse the currently open sheet to its bottom-screen carousel view.
  const handlePillCollapse = useCallback(() => {
    setCollapseSheetSignal(c => c + 1);
  }, []);

  // Builds the same CountryCluster shape handleCountryPress uses, for a given country —
  // shared by the destination branch below so selectedCountry always reflects the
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
    // Search is a lateral jump from wherever the user was — a destination picked this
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
    }
  }, [handleCountryPress, handleMarkerPress, region, selectedCountry, savedDestinations, buildCountryCluster, addRecentSearch]);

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

    // The user just started panning/pinching the map — drop whichever destination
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
      endZoomInTier();
      releaseBackPlan();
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
      if (selectedCountryRef.current && !selectedDestRef.current && !countryHomeRegionRef.current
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
    // suppressDestReturnPromptRef (set for the duration of the app's own camera moves) protects this unthrottled path,
    // which runs on every raw camera-changed event, from misreading those moves as a user pan.
    if (selectedDestRef.current && dh && !suppressDestReturnPromptRef.current) {
      const zoomedOut  = state.properties.zoom < destHomeZoomRef.current - DEST_ZOOMED_OUT_LEVELS;
      // The same rule as showDestReturnPrompt (destPannedAway).
      const pannedAway = destPannedAway(lat, lng, latDelta, lngDelta, dh);
      animatePrompt(zoomedOut || pannedAway, destReturnPromptVisibleRef, destReturnPromptProgress);
    } else {
      animatePrompt(false, destReturnPromptVisibleRef, destReturnPromptProgress);
    }

    // Throttle the region-state updates — tightened from the original 24ms (~40fps) to 3ms.
    // 3ms is below any real display's frame interval (even 120Hz is ~8.3ms/frame), so this no
    // longer meaningfully throttles at all — in practice every camera-changed event Mapbox
    // actually fires gets through, capped only by however often the native side emits them.
    // Everything that decides which pins/pills are even in the plan (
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
        if (!planHoldRef.current) { releaseHeldSelection(); releaseBackPlan(); return; }
        // Landed: keep the plan (planLandedRef) and drop its safety timer, which would otherwise re-plan a few seconds later.
        planLandedRef.current = { country: selectedCountryRef.current?.countryCode ?? null, dest: selectedDestRef.current?.id ?? null };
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
  }, [returnPromptProgress, destReturnPromptProgress, mapGestureAtSV, releaseHeldSelection, releaseBackPlan]);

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
    // The new pin data is drawn: a camera move waiting for it starts (see runCameraAfterPins). This idle comes before that
    // move, so it ends none of the plans made for it: ending a back tap's plan here (releaseBackPlan, below) left
    // "← Country"'s zoom-out to the live zoom, its photo pins fading in and out tier by tier on the way out and the last
    // ones arriving after it had landed.
    const movePending = !!cameraAfterPinsRef.current;
    if (cameraAfterPinsRef.current && Date.now() - cameraAfterPinsRef.current.since >= CAMERA_AFTER_PINS_MIN_MS) fireCameraAfterPins();
    if (!movePending && zoomInTierRef.current && Date.now() - zoomInTierRef.current.since > ZOOM_IN_TIER_MIN_MS) endZoomInTier();
    // A close's zoom-out has settled: let the pin/pill planning drop the old selection. Not a landed plan, which stands
    // until the user's next move (see planLandedRef).
    if (!planLandedRef.current && !movePending) {
      releaseHeldSelection();
      releaseBackPlan();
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

    pp(`idle zoom=${state.properties.zoom.toFixed(3)} movePending=${movePending}`);   // TEMP probe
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
        && !selectedDestRef.current) {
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
    // exactly what should scope this to "country selected, no destination".
    const capturePending = countryCacheArmRef.current !== null && Date.now() < countryCacheArmRef.current.at;
    if (selectedCountryRef.current && !selectedDest && !countryHomeRegionRef.current && !capturePending) {
      countryHomeRegionRef.current = newRegion;
      setCountryHomeRegion(newRegion);
    }

    if (mapState === 'world' && !selectedDest) {
      if (newRegion.latitudeDelta >= 0.5) {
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

  // Promoted photo destinations. The selected destination is not treated separately: destPinPlan's plan already puts it
  // in photoIds at every zoom.
  // The plan is recomputed on every camera frame (it is a function of continuous zoom) but its RESULT only changes at
  // threshold crossings. Downstream lists are keyed on this stable copy, so a frame that changes nothing costs nothing
  // beyond the plan itself — no new arrays, no marker-list rebuild, no extra renders — and a frame that does change
  // something reacts immediately instead of queueing behind a pile of no-op re-renders.
  const stablePhotoIds = useStableSet(destPinPlan.dataIds);
  const promotedDests = useMemo(() => DESTINATIONS
    .filter(d => stablePhotoIds.has(d.id))
    .sort((a, b) => b.rank - a.rank), // deterministic order
  [stablePhotoIds]);
  const renderedPhotoDests = useExitingItems(promotedDests, d => d.id);

  const destPhotoMarkers = useMemo(() => NATIVE_DEST_PINS ? null : renderedPhotoDests
    .map(({ item: dest, exiting }) => {
      const isVisited  = visitIndex.isDestVisited(dest.id);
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
          <FadePin exiting={exiting}>
            {/* The selected destination's own pin persists while zooming out. Tapping it only re-frames the camera on the
                destination's default view (handleResetToDest, same as the breadcrumb) — it does NOT re-select it, so the
                sheet stays as it is. A pinch that ends over it is filtered out by pressBlocked (a pinch has two fingers). */}
            <Pressable disabled={exiting} onPress={() => { if (pressBlocked()) return; if (isSelectedDest) handleResetToDest(); else handleMarkerPress(dest); }}>
              <DestPin
                dest={dest}
                isVisited={isVisited}
                isSelected={isSelectedDest} pinState="photo" hideLabel={destPinPlan.labelHiddenIds.has(dest.id)}
              />
            </Pressable>
          </FadePin>
        </MapboxGL.MarkerView>
      );
    }),
  [renderedPhotoDests, selectedDest, savedDestinations, visitIndex, handleMarkerPress, handleResetToDest, destPinPlan]);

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
    // every close . A tier that is off at the target stays in its layer,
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
    for (const dest of promotedDests) {
      const visited = visitIndex.isDestVisited(dest.id);
      const badge = 0;
      // No separate selected look: a new image name would remount the image and flash the placeholder disc.
      const selected = false;
      const img = destPinImageName(dest.id, visited, badge, selected);
      if (!specs.has(img)) { specs.set(img, { name: img, dest, visited, badge, selected }); added = true; }
      // The pin and its name are separate features, each in its own tier's layer (the name may show from a later zoom
      // than its pin; see destPhotoPlan).
      const coordinates = [dest.coordinates.longitude, dest.coordinates.latitude];
      features.push({
        type: 'Feature', id: dest.id, geometry: { type: 'Point', coordinates },
        properties: { id: dest.id, img, vis: visited ? 1 : 0, label: '', sort: destSortKey(dest.id), tier: planTier(destPhotoPlan.fadeTier.get(dest.id) ?? '') },
      });
      const nameTier = destPhotoPlan.nameTier.get(dest.id);
      if (nameTier !== undefined) features.push({
        type: 'Feature', id: `${dest.id}:name`, geometry: { type: 'Point', coordinates },
        properties: { id: dest.id, img: '', label: dest.name, sort: destSortKey(dest.id), tier: planTier(nameTier) },
      });
    }
    // Register the pin image of every planned destination: one that registered only when it came into the data appeared
    // late, once its photo had loaded.
    for (const dest of DESTINATIONS) {
      if (!stablePhotoIds.has(dest.id)) continue;
      const visited = visitIndex.isDestVisited(dest.id);
      const badge = 0;
      const img = destPinImageName(dest.id, visited, badge, false);
      if (!specs.has(img)) { specs.set(img, { name: img, dest, visited, badge, selected: false }); added = true; }
    }
    if (added) destPinSpecListRef.current = [...specs.values()];
    // TEMP probe
    { const w = features.filter(f => f.properties?.id === 'wyndham').map(f => `${f.properties?.img ? 'pin' : 'name'}(tier=${f.properties?.tier},sort=${f.properties?.sort})`).join(' ');
      pp(`pins n=${features.length} camZoom=${camZoom.toFixed(3)} tierZoom=${tierZoom.toFixed(3)} zin=${zoomInTierRef.current ? zoomInTierRef.current.target.toFixed(3) : '-'} planZoom=${planZoom.toFixed(3)} wyndham=[${w || 'absent'}] fade=${destPhotoPlan.fadeTier.get('wyndham')}@${destGateZooms()[destPhotoPlan.fadeTier.get('wyndham') ?? '']?.toFixed(3)} nameT=${destPhotoPlan.nameTier.get('wyndham')}@${destGateZooms()[destPhotoPlan.nameTier.get('wyndham') ?? '']?.toFixed(3)} on=${[...destTierOnRef.current].filter(([,v]) => v).map(([k]) => k || "''").join(',')} plan=${planCountry?.countryCode}/${planDest?.id ?? '-'} backPlan=${backPlan}`); }
    return { shape: { type: 'FeatureCollection' as const, features }, specs: destPinSpecListRef.current };
  }, [promotedDests, visitIndex, destPhotoPlan, planDest, stablePhotoIds, backPlan, closeTarget]);

  // The selected pin's halo layers (SelectedHaloLayers): one per tier, styled like that tier's pins. Kept as the same
  // array while nothing in it changes (the styles are cached objects), so the memoized component skips the map screen's
  // renders.
  const haloStrength = mapType === 'satellite' ? SATELLITE_HALO_STRENGTH : 1;
  const haloLayersNow = destTierOrder().map(tier => ({ tier, style: haloTierStyle(tier, destTierOn(tier), haloStrength) }));
  const haloLayersRef = useRef(haloLayersNow);
  const prevHalo = haloLayersRef.current;
  if (prevHalo.length !== haloLayersNow.length || haloLayersNow.some((l, i) => l.tier !== prevHalo[i].tier || l.style !== prevHalo[i].style)) {
    haloLayersRef.current = haloLayersNow;
  }
  const haloLayers = haloLayersRef.current;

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
  const sheetKind: 'country' | 'dest' | null =
    mapState !== 'world' && effDest ? 'dest'
    : effCountry && !effDest ? 'country'
    : null;
  sheetKindRef.current = sheetKind;
  // ── Sheet swaps ──────────────────────────────────────────────────────────────────────────────────────────
  // Whenever the sheet on screen is replaced by another (country <-> destination in either direction, or one
  // destination / country's sheet by another of the same kind), the old sheet is kept on screen as a
  // non-interactive OUTGOING copy that slides off the bottom while the new sheet rises from below. The copy is drawn
  // from a snapshot of what the old sheet showed, starts where it rested (sheetPose), and removes itself when its
  // slide finishes. The live sheet is re-keyed per swap so it mounts fresh and pops up.
  // Not animated — the sheets just swap in place, as before — when the old sheet had no resting pose (full screen, or
  // already exiting) or the user is mid map gesture (the sheets stay peeked out of the way then).
  type SheetSnap = { identity: string; kind: 'country' | 'dest'; cluster: CountryCluster | null; dest: Destination | null; liveKey?: number };
  const sheetIdentity = sheetKind === 'country' ? `country:${effCountry?.countryCode}`
    : sheetKind === 'dest' ? `dest:${selectedDest?.id}` : null;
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
      identity: sheetIdentity, kind: sheetKind, cluster: effCountry, dest: selectedDest,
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
  // replaced by a country's (no destination sheet takes its place), the mounted sheet slides itself off
  // instead of being dropped and re-mounted as an outgoing copy (a second destination sheet mount, ~100 ms, in the
  // busiest commit of the swap). Same element position and key, so React keeps the instance.
  const liveDestSheet = mapState !== 'world' && !!effDest;
  const destLeavesInPlace = !liveDestSheet && leavingSheetRef.current?.kind === 'dest' && !!leavingSheetRef.current.dest && leavingSheetRef.current.liveKey !== undefined;
  // The pills' owner for this commit: the sheet sliding off while a swap animates, the live sheet otherwise. Applied before
  // the frame is drawn, in the same commit that mounts the outgoing copy and starts its slide, so the incoming sheet
  // mounting underneath never gets to move the pills.
  const pillOwner = pillOwnerFor({
    liveKind: sheetKind,
    leaving: !leavingSheetRef.current ? null : destLeavesInPlace ? 'dest-in-place' : 'copy',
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
  // The "← Parent" labels: one for the live sheet and, during a swap, one for the sheet sliding off. Each shows only while
  // its sheet holds the pills (BackPillLabel), so the label switches on the UI thread the frame the pills pass over,
  // never a render early or late. A country sheet has no "← Parent".
  const liveBack = sheetKind === 'dest' && selectedDest ? { name: selectedDest.country, owner: PILL_OWNER.dest, peekOnly: false }
    : null;
  const leavingSheet = leavingSheetRef.current;
  const leavingBack = !leavingSheet ? null : {
    name: leavingSheet.kind === 'dest' ? leavingSheet.dest?.country ?? null : null,
    owner: destLeavesInPlace ? PILL_OWNER.dest : PILL_OWNER.leavingCopy,
    peekOnly: false,
  };


  // Stable identities for the destination sheet's callback props (see useStableCallback).
  const destSheetOnClose = useStableCallback(handleCloseDestinationSheet);
  const destSheetOnExpand = useStableCallback(handleSheetExpand);
  const destSheetOnCollapse = useStableCallback(handleCloseSheet);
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
          // A tap that lands on a destination's NAME (drawn below its pin, outside the marker's box) opens it, matched
          // against the label rects the planner computed.
          const c = e?.geometry?.coordinates;
          if (c && !pressBlocked()) {
            const PAD = 6;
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
            destination is open, even one drilled into from this country, where selectedCountry deliberately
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
        <MapboxGL.Images images={SELECTED_HALO_IMAGES} />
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
              // tier is switched off, or one below its tier's gate (hidden natively before destTierOn catches up).
              const shows = (f: GeoJSON.Feature) => {
                const tier = String(f.properties?.tier ?? '');
                return !(tier === DEST_TIER_UNDRAWN || destTierOnRef.current.get(tier) === false || !destGateOn(tier, camZoomRef.current));
              };
              const hit = e.features.find(shows);
              const id = hit?.properties?.id as string | undefined;
              // Only hidden pins under the tap: this source is drawn above the dots, so it took the tap from them. Hand it on.
              if (!id) { pressDotAt(e.coordinates.longitude, e.coordinates.latitude); return; }
              pressDest(id);
            }}
          >
            {/* The selected destination's pin: a halo under it, below every pin layer. One halo layer per tier, filtered and
                faded exactly like that tier's pin layer (haloTierStyle), so the halo goes when its pin turns back into a
                dot rather than lingering. One array with the pin layers, as ShapeSource takes. */}
            {[
            <SelectedHaloLayers key="selected-halo" destId={selectedDest?.id ?? ''} layers={haloLayers} />,
            ...destTierOrder().map((tier, i, all) => (
              <MapboxGL.SymbolLayer
                key={tier || 'ungated'}
                id={`destPhotoSymbols-${tier || 'ungated'}`}
                aboveLayerID={i === 0 ? `destSelectedHalo-${all[all.length - 1] || 'ungated'}` : `destPhotoSymbols-${all[i - 1] || 'ungated'}`}
                filter={['==', ['get', 'tier'], tier] as any}
                // The tier's gate is in its opacity (destTierStyle): Mapbox hides it the frame the camera zooms out past
                // the gate, where destTierOn only learns of the zoom a render later (half a second and more behind a fast
                // pinch, in which the pins of the tiers the camera had already left stayed up and piled together). The
                // fade back in on the way in is still destTierOn's. A close or back plan (backPlan), whose fly-to can dip
                // below the target's gates on its way out, moves the pins it shows to the ungated '' layer instead.
                style={destTierStyle(tier, destTierOn(tier))}
              />
            )),
            ]}
          </MapboxGL.ShapeSource>
        )}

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
              placeholder={SEARCH_PLACEHOLDER}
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
      {(selectedCountry || selectedDest) && (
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
          {shownCrumb && !shownCrumb.countryOnly ? (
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
          country/destination, exactly like the other sheets are mutually exclusive
          with each other. ─────────────────────────────────────────────────────────────── */}
      {/* Stays mounted (hidden off-screen) behind a selection, so closing it slides the sheet straight back up, and
          (hidden in place) while search is open, so closing search shows it again at once, where it was. It used to
          unmount for search and be built again on the close, its whole feed, which held it back a noticeable moment. */}
      <ExploreSheet
        hidden={!!(selectedCountry || selectedDest)}
        searching={searchFocused}
        collapseSignal={peekSheetSignal}
        onSnapStateChange={handleExploreSnapChange}
        onSelectDestination={handleExploreSelect}
        onMountSnap={handleExploreMountSnap}
        mapGestureAtSV={mapGestureAtSV}
        onSearchPress={handleExploreSearchPress}
      />

{/* ── Country sheet ─────────────────────────────────────────────────── */}
      {effCountry && !effDest && (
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
          // Wasn't wired before — sheetSnapStateRef (shared with DestinationSheet's
          // own peek-on-pan gate) went stale at whatever it last was BEFORE the country sheet
          // opened, and stayed stale for as long as the country sheet was shown (it has no
          // 'peek' state itself, so nothing ever corrected the ref back). The next
          // destination sheet opened afterward could then read that stale value and
          // silently skip its own first peek-on-pan bump. CountrySheet already implements
          // and calls onSnapStateChange with its own 'collapsed'/'full' states — just never
          // had anywhere to report to.
          onSnapStateChange={handleSheetSnapStateChange}
        />
      )}

      {/* ── Unified destination sheet */}
      {(liveDestSheet || destLeavesInPlace) && (
        <DestinationSheet
          key={liveDestSheet ? `dest-${sheetSwapKey}` : `dest-${leavingSheetRef.current!.liveKey}`}
          destination={liveDestSheet ? selectedDest! : leavingSheetRef.current!.dest!}
          leaveNow={!liveDestSheet}
          onExited={handleLeavingSheetExited}
          onClose={destSheetOnClose}
          onExpand={destSheetOnExpand}
          onCollapse={destSheetOnCollapse}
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
              leaving
              onExited={handleLeavingSheetExited}
              enterFromPrevious
            />
          )}
        </View>
      )}

      {/* ── Back pill — visible through collapsed/full for the country and destination
          sheets (each one's own close button was removed in favor of this pill
          gliding to take its place at full screen — see each sheet's own pillOffsetSV
          reaction). Rendered after the sheets above (not before) so it reliably paints on
          top of them, reinforcing its zIndex rather than depending on it alone. */}
      {(selectedCountry || selectedDest) && (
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
              // place of the X. Half-screen and peek: an X that closes to the map. Beside it, "← Parent" (a
              // destination's country; a country has none), which fades out as the sheet slides up to full screen and back in as it slides down
              // (upPillBackPeekStyle), rather than popping when the snap state flips.
              const full = mapState === 'sheet';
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
// faded out as the sheet slides up to full screen (peekOnly: shown only at peek). Keyed by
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
