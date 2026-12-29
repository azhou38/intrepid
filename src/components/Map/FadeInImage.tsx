import React, { useEffect, useState } from 'react';
import { View, StyleSheet, type StyleProp, type ImageStyle } from 'react-native';
import Reanimated, { useSharedValue, useAnimatedStyle, useAnimatedReaction, withTiming, Easing, type SharedValue } from 'react-native-reanimated';
import { Image as ExpoImage, type ImageLoadEventData } from 'expo-image';
import { subjectCoverRect, subjectCoverRectUI, type Subject } from '../../utils/subjectCrop';
import { placeholderFor, type Placeholder } from '../../utils/photoCache';
import { offlineUri } from '../../utils/offlinePhotos';

/**
 * Drop-in replacement for `Image` that cross-fades in once its data actually loads, instead of
 * popping in abruptly the frame a network-loaded header/hero photo arrives. Pass `instant` when
 * the source was already resolved before this ever mounted (e.g. a warm cache hit) — those
 * should appear immediately, not replay a fade the user never actually waited through.
 *
 * `subject` (see utils/subjectCrop) places a 'cover' photo so its subject sits as near the middle of the box as the
 * photo allows, instead of the plain centre crop. The photo then stays hidden until both its own size and the box's
 * are known, so it never shows centred first and jumps.
 */
// `frame`: the box this photo fills has a width that never changes and a height that animates between `fullH` and `minH`
// (a sheet's header while the sheet is dragged). The photo is then placed on the UI thread, in step with that height, and
// moves in a straight line from its full-height framing to its shortest framing (each the same 'cover' crop it gets at
// rest), instead of being re-fitted to a measured box a frame late at every step.
export type AnimatedFrame = { width: number; fullH: number; height: SharedValue<number>; minH: SharedValue<number> };

// Drawn with expo-image, which keeps every photo in a memory and disk cache of its own (React Native's Image left them to
// the system's small URL cache, which iOS empties when it likes, so photos already seen downloaded again). While a photo
// loads, its blurhash (utils/photoCache placeholderFor) shows in its place: its colours and shape, blurred, under the
// fade, instead of an empty box. A photo kept on the phone (utils/offlinePhotos: visited places) loads from that file.
type Props = {
  source: { uri?: string };
  style?: StyleProp<ImageStyle>;
  resizeMode?: 'cover' | 'contain' | 'stretch' | 'center';
  onLoad?: () => void;
  instant?: boolean;
  subject?: Subject;
  frame?: AnimatedFrame;
  fadeMs?: number;
  // A smaller copy of the same photo that is probably already loaded (a spot's carousel card, 960 px): shown over the
  // blurhash while this larger one loads, so a hero opened from that card is sharp at once instead of blurred for the
  // second or two the full-size download takes. expo-image serves it from its memory cache, so it costs nothing.
  lowRes?: string;
};
type Inner = Omit<Props, 'source' | 'resizeMode'> & { remote?: string; uri?: string; fit: 'cover' | 'contain' | 'fill' | 'none'; placeholder: Placeholder | null };

const FIT = { cover: 'cover', contain: 'contain', stretch: 'fill', center: 'none' } as const;

export default function FadeInImage({ source, resizeMode = 'cover', ...rest }: Props) {
  const remote = source?.uri;
  const uri = offlineUri(remote) ?? remote;
  // A blurred stand-in only behind a photo that will cover its box: around a 'contain' photo it would show as bands.
  const placeholder = resizeMode === 'cover' ? placeholderFor(remote) : null;
  const inner = { ...rest, remote, uri, fit: FIT[resizeMode], placeholder };
  if (rest.frame) return <FramedImage {...inner} frame={rest.frame} />;
  return <BoxImage {...inner} />;
}

// A local file is already on the phone: caching it again on disk would only store it twice.
const cachePolicyFor = (uri?: string) => (uri?.startsWith('file:') ? 'memory' : 'memory-disk');
const loadedSize = (e: ImageLoadEventData) => (e?.source?.width && e?.source?.height ? { w: e.source.width, h: e.source.height } : null);

// The blurhash, filling the box at the crop the photo will get (the subject placement, from the photo's aspect ratio).
function PlaceholderImage({ placeholder, rect }: { placeholder: Placeholder; rect: object }) {
  return <ExpoImage source={placeholder.source} style={rect} contentFit="cover" cachePolicy="memory" />;
}

// Each photo's pixel size, once it has loaded: a photo shown again (a sheet remounted for the same place, as going back
// from a spot to its destination does) is laid out at its framing from its first frame. Learned only from onLoad, the
// photo's box (a layout change, applied a frame or two late) still had the old size while the framing scale (a transform,
// applied at once) already assumed the new one, so the photo showed narrower than the header, dark backdrop either side.
const naturalSizes = new Map<string, { w: number; h: number }>();

// `instant` (a cached photo URL) skips the fade only when the photo is ready within this long of mounting. A cached URL
// is not a decoded image: one still loading when a sheet came up (back from a spot to its destination) popped in over
// the dark header a few hundred ms later. Ready later than this, it fades in like any other.
const INSTANT_WINDOW_MS = 100;

// The fade from the blurhash to the photo: slow enough to read as the picture sharpening, not a cut. Without a blurhash
// (the plain dark box) the quicker fade stays.
const BLUR_FADE = { duration: 600, easing: Easing.inOut(Easing.quad) };
const QUICK_FADE = { duration: 220, easing: Easing.out(Easing.quad) };

// After a photo has loaded, how long its framing may take to land before it is shown anyway (at whatever crop it has).
const PLACE_FAILSAFE_MS = 500;

// The photo's size before it loads: the one it had last time it was shown, else its blurhash's aspect ratio (only the
// ratio matters to its framing). Laid out at its framing from the first frame, the photo appears in place; framed only
// once it had loaded, a slow photo showed at the header's plain crop first and then visibly resized to its framing.
const seedSize = (remote: string | undefined, placeholder: Placeholder | null) =>
  (remote ? naturalSizes.get(remote) : undefined) ?? (placeholder ? { w: placeholder.aspect * 1000, h: 1000 } : undefined);
const sameAspect = (a: { w: number; h: number }, b: { w: number; h: number }) => Math.abs(a.w / a.h - b.w / b.h) < 0.01 * (a.w / a.h);

function FramedImage({ instant, onLoad, style, subject, frame, remote, uri, placeholder }: Inner & { frame: AnimatedFrame }) {
  const opacity = useSharedValue(0);
  const known = seedSize(remote, placeholder);
  const naturalW = useSharedValue(known?.w ?? 0), naturalH = useSharedValue(known?.h ?? 0);
  // The photo's laid-out width (onLayout). The framing transform below assumes the photo's box already has its framing
  // size; until the layout has caught up it is left off, and the box (the header's full size, 'cover') fills the header.
  const laidW = useSharedValue(known ? -1 : 0);
  const laidY = useSharedValue(0);
  const sx = subject?.x ?? 0.5, sy = subject?.y ?? 0.5, zoom = subject?.zoom ?? 1;
  // Whether the photo is laid out at its framing: its size was known at mount, or it has loaded and the layout has caught
  // up with the framing size. The photo stays hidden until then and fades in from there. A photo seen for the first time
  // (the first destination opened after a launch) used to fade in at once, at the plain centred crop it has before its
  // size is known, and then jump to its framing when that layout landed, a few frames late (later still mid-slide).
  const placed = useSharedValue(known ? 1 : 0);
  // The photo has loaded: it is shown once it has, and is placed. (Shown on a timer instead, a photo slower than the
  // timer appeared the moment it arrived, with no fade, at the wrong crop.)
  const loaded = useSharedValue(0);
  const [mountedAt] = useState(Date.now);
  const fade = placeholder ? BLUR_FADE : QUICK_FADE;
  const fadeIn = () => {
    'worklet';
    opacity.value = instant && Date.now() - mountedAt < INSTANT_WINDOW_MS ? 1 : withTiming(1, fade);
  };
  useAnimatedReaction(() => {
    const nw = naturalW.value, nh = naturalH.value;
    if (placed.value || !nw || !nh) return false;
    const a = subjectCoverRectUI(frame.width, frame.fullH, nw, nh, sx, sy, zoom);
    return laidW.value > 0 && Math.abs(laidW.value - a.width) <= 1 && Math.abs(laidY.value - a.top) <= 1;
  }, (now, prev) => { if (now && !prev) { placed.value = 1; if (loaded.value) fadeIn(); } });
  const failsafe = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (failsafe.current) clearTimeout(failsafe.current); }, []);
  // Laid out once at the full-height framing; the move toward the shortest framing is a transform (both framings cover
  // the box at the photo's own aspect, so one is the other scaled and moved). Animating left/top/width/height instead
  // re-laid-out the screen on every frame of a sheet drag.
  const layoutStyle = useAnimatedStyle(() => {
    const nw = naturalW.value, nh = naturalH.value;
    if (!nw || !nh) return { position: 'absolute', left: 0, top: 0, width: frame.width, height: frame.fullH };
    const a = subjectCoverRectUI(frame.width, frame.fullH, nw, nh, sx, sy, zoom);
    return { position: 'absolute', left: a.left, top: a.top, width: a.width, height: a.height };
  });
  const animStyle = useAnimatedStyle(() => {
    const nw = naturalW.value, nh = naturalH.value;
    if (!nw || !nh) return { opacity: opacity.value, transform: [{ translateX: 0 }, { translateY: 0 }, { scale: 1 }] };
    const minH = Math.min(frame.minH.value, frame.fullH);
    const a = subjectCoverRectUI(frame.width, frame.fullH, nw, nh, sx, sy, zoom);
    // laidW -1: the size was known at mount, so the first layout already had the framing size.
    if (laidW.value !== -1 && Math.abs(laidW.value - a.width) > 1) return { opacity: opacity.value, transform: [{ translateX: 0 }, { translateY: 0 }, { scale: 1 }] };
    const b = subjectCoverRectUI(frame.width, minH, nw, nh, sx, sy, zoom);
    const span = frame.fullH - minH;
    const p = span > 0 ? Math.max(0, Math.min(1, (frame.fullH - frame.height.value) / span)) : 0;
    // The framing for this height, as a scale about the full framing's centre and a move of that centre.
    const w = a.width + (b.width - a.width) * p;
    const cx = (a.left + (b.left - a.left) * p) + w / 2;
    const cy = (a.top + (b.top - a.top) * p) + (a.height + (b.height - a.height) * p) / 2;
    return {
      opacity: opacity.value,
      transform: [{ translateX: cx - (a.left + a.width / 2) }, { translateY: cy - (a.top + a.height / 2) }, { scale: w / a.width }],
    };
  });
  return (
    <View style={[style as any, { overflow: 'hidden' }]} pointerEvents="none">
      {placeholder && (
        <PlaceholderImage placeholder={placeholder} rect={subjectCoverRect(frame.width, frame.fullH, placeholder.aspect, 1, subject)} />
      )}
      <Reanimated.View
        style={[layoutStyle, animStyle]}
        onLayout={e => { laidY.value = e.nativeEvent.layout.y; if (laidW.value !== -1) laidW.value = e.nativeEvent.layout.width; }}
      >
        <ExpoImage
          source={uri ? { uri } : null}
          style={StyleSheet.absoluteFill}
          contentFit="cover"
          cachePolicy={cachePolicyFor(uri)}
          onLoad={e => {
            const size = loadedSize(e);
            if (size) {
              // A real size that differs from the seeded one re-frames the photo, and it waits (hidden) for that layout.
              if (known && !sameAspect(known, size)) { placed.value = 0; laidW.value = 0; }
              naturalW.value = size.w; naturalH.value = size.h;
              if (remote) naturalSizes.set(remote, size);
            }
            loaded.value = 1;
            if (placed.value) fadeIn();
            else failsafe.current = setTimeout(() => { placed.value = 1; fadeIn(); }, PLACE_FAILSAFE_MS);
            onLoad?.();
          }}
        />
      </Reanimated.View>
    </View>
  );
}

// `fadeMs`: a slower, gentler fade (ease in and out) than the default quick one, for a photo arriving over a dark tile.
function BoxImage({ instant, onLoad, style, subject, fadeMs, remote, uri, fit, placeholder, lowRes }: Inner) {
  const opacity = useSharedValue(instant && !subject ? 1 : 0);
  const animStyle = useAnimatedStyle(() => ({ opacity: opacity.value }));
  const [box, setBox] = useState<{ w: number; h: number } | null>(null);
  // Seeded before the photo loads (seedSize), so a subject photo is laid out at its framing from the first frame.
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(() => (subject ? seedSize(remote, placeholder) ?? null : null));
  const [loaded, setLoaded] = useState(false);
  const placed = !!subject && !!box && !!natural;
  const [mountedAt] = useState(Date.now);

  const show = () => {
    opacity.value = instant && Date.now() - mountedAt < INSTANT_WINDOW_MS ? 1
      : withTiming(1, fadeMs ? { duration: fadeMs, easing: Easing.inOut(Easing.quad) } : placeholder ? BLUR_FADE : QUICK_FADE);
  };
  // Shown once it has loaded and (a subject photo) is placed: never on a timer before it has loaded, which showed a slow
  // photo the moment it arrived, unfaded and at the wrong crop.
  useEffect(() => {
    if (!loaded) return;
    if (!subject) { if (!instant) show(); return; }
    if (placed) { show(); return; }
    const t = setTimeout(show, PLACE_FAILSAFE_MS);   // its framing never landed: shown at the plain crop
    return () => clearTimeout(t);
  }, [loaded, placed]);

  const handleLoad = (e: ImageLoadEventData) => {
    if (subject) {
      const size = loadedSize(e);
      if (size && !(natural && sameAspect(natural, size))) setNatural(size);
    }
    setLoaded(true);
    onLoad?.();
  };

  const image = (rect: object) => (
    <Reanimated.View style={[rect, animStyle]}>
      <ExpoImage source={uri ? { uri } : null} style={StyleSheet.absoluteFill} contentFit={fit} cachePolicy={cachePolicyFor(uri)} onLoad={handleLoad} />
    </Reanimated.View>
  );
  const placeholderRect = placeholder && box
    ? subjectCoverRect(box.w, box.h, placeholder.aspect, 1, subject)
    : StyleSheet.absoluteFill;

  return (
    <View
      style={[style as any, { overflow: 'hidden' }]}
      pointerEvents="none"
      onLayout={subject || placeholder || lowRes ? ev => { const { width, height } = ev.nativeEvent.layout; setBox({ w: width, h: height }); } : undefined}
    >
      {placeholder && <PlaceholderImage placeholder={placeholder} rect={placeholderRect} />}
      {lowRes && lowRes !== uri && fit === 'cover' && (
        <ExpoImage
          source={{ uri: lowRes }}
          style={natural && box ? subjectCoverRect(box.w, box.h, natural.w, natural.h, subject) : placeholderRect}
          contentFit="cover" cachePolicy="memory-disk"
        />
      )}
      {image(placed ? subjectCoverRect(box!.w, box!.h, natural!.w, natural!.h, subject) : StyleSheet.absoluteFill)}
    </View>
  );
}
