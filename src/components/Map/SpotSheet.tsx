import React, { useRef, useEffect, useLayoutEffect, useState, useMemo, useCallback } from 'react';
import FlagImage from '../FlagImage';
import { beginSheetMotion, endSheetMotion, sheetInMotion } from '../../utils/sheetMotion';
import {
  View, Text, StyleSheet, Pressable, ScrollView, Alert,
  Dimensions, Platform, Linking, Image,
} from 'react-native';
// Aliased — only the horizontal carousel below is swapped to this GH-aware ScrollView, so
// its native pan can properly arbitrate (via the vertical `pan` gesture's own
// activeOffsetY/failOffsetX) against the vertical expand-to-full gesture instead of racing
// it. The rest of the file's ScrollViews stay plain RN ones.
import { ScrollView as GHScrollView, Gesture, GestureDetector } from 'react-native-gesture-handler';
// The whole sheet's drag/settle system is Reanimated + Gesture Handler worklets now, matching
// DestinationSheet exactly (see slideAnim's own comment) — aliased to `Reanimated` rather than
// importing a plain `Animated` name, since `View`/`Pressable`/etc above already come from core
// react-native and mixing the two default-export namings would be confusing.
import Reanimated, {
  useSharedValue, useAnimatedStyle, useAnimatedReaction, withTiming, runOnJS, runOnUI,
  interpolate, interpolateColor, Extrapolation, Easing, scrollTo, useAnimatedRef, withDelay
} from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { SharedValue } from 'react-native-reanimated';
import { pillBottomForSheet } from '../../utils/navTransitions';
import Svg, { Defs, LinearGradient as SvgLinearGradient, Stop, Rect } from 'react-native-svg';
import PatternPlaceholder from './PatternPlaceholder';
import { Check, Clock, ChevronUp, ChevronDown, ChevronLeft, ChevronRight, LayoutGrid, Plus,
         ExternalLink, Ticket, Globe, Image as ImageIcon } from 'lucide-react-native';
import * as Haptics from 'expo-haptics';
import { useStore, useVisitIndex } from '../../store';
import type { Destination, Visit } from '../../types';
import type { Spot } from '../../data/spots';
import { formatSpotCost, splitSpotCost, spotCostLabel, formatVisitTime, spotCostTone, visitTimeTone, spotCountry, spotCountryCode, spotDestination, spotPhotoTitle } from '../../data/spots';
import { photoCache, thumbCache, getOrFetchWikiThumbnail, HEADER_PX } from '../../utils/photoCache';
import { showVisitToast } from './VisitToast';
import { buildThumbUrl, type ManifestEntry } from '../../utils/imageUrl';
import spotGalleries from '../../data/spotGalleries.json';
import CircleFlag from '../CircleFlag';
import { CARD_SCRIM_FADE, CARD_SCRIM_ABOVE, cardScrimStops } from './cardScrim';
import { fitNameSizeExact, breakNameLinesExact } from '../../utils/fitNameFontSize';
import { photoSubject } from '../../utils/subjectCrop';
import { titleStatGap } from '../../utils/titleStatGap';
import FadeInImage from './FadeInImage';
import { Image as ExpoImage } from 'expo-image';
import SpotCard from './SpotCard';
import { sheetPose } from './sheetPose';
import EntityPhoto from './EntityPhoto';
import { NO_PHOTO } from '../../data/imageOverrides';
import {
  VisitCardList, VisitModuleSheet, PhotoGalleryModal, StarRating,
  useDeferredMount,
  useTabScrollMemory,
  usePanelShift,
  trackRoom,
  AIContentNote, nameFontSize, heroFontSize,
} from './sheetShared';

const { height: H, width: W } = Dimensions.get('window');
// How long a carousel card must stay the active one before its full-size hero photo is fetched (see activeCardPhoto).
const HERO_PREFETCH_SETTLE_MS = 500;

const heroNameSize = (name: string) => {
  const fontSize = heroFontSize(name, [34, 29, 25, 21], W - 48);
  return { fontSize, lineHeight: Math.round(fontSize * 1.1) };
};
const cardNameW = () => CARD_W - 32;
const cardNameSize = (name: string) => {
  // Full size (25) while the name fits on two lines, else three lines down to 21 and four lines held at 23, sized by the
  // font's real glyph widths so a long name uses the card's full width instead of shrinking early.
  const fontSize = fitNameSizeExact(name, 25, 12, cardNameW(), 22, -0.3);
  // The margin under the title is sized so the visible gap to the time/cost line is the same at every font size.
  return { fontSize, lineHeight: Math.round(fontSize * 1.12), marginBottom: titleStatGap(fontSize, 1.12, CARD_TITLE_STAT_GAP) };
};
// Practical info — time needed and cost — in plain black, both on the carousel cards and in the
// sheet's gray box. Deliberately not green: across the app green means "visited".
const INFO_INK = '#111827';

const FULL_POS    = 0;
const CLOSE_POS   = H + 40;  // fully off-screen
// Sheet settle curve — matches DestinationSheet's own SNAP_CONFIG exactly (same duration,
// same ease-out-cubic, no spring), so this sheet's back pill behaves identically to
// DestinationSheet's rather than the bouncier feel a damped spring gives. A single config now
// (not two, one per animation system) — the whole sheet runs on Reanimated, same as
// DestinationSheet, so there's no more core-Animated/Reanimated Easing split to keep in sync.
const SNAP_CONFIG = { duration: 280, easing: Easing.out(Easing.cubic) };
const MOUNT_SLIDE_DELAY_MS = 80;   // see transitionTo: the slide-in waits out the mount frames
// The slide-in on mount: a little slower than a snap (SNAP_CONFIG's 280 ms), and after the mount frames, so it reads as one
// steady rise rather than one whose start was swallowed by the frames that build the sheet.
const MOUNT_SLIDE_CONFIG = { duration: 360, easing: Easing.out(Easing.cubic) };
// When the slide-in starts (from mount) and how long it runs: MapScreen times the spot's camera move from these (a camera
// flying under the fast part of the slide made it stutter).
export const SPOT_SHEET_SLIDE_IN_START_MS = MOUNT_SLIDE_DELAY_MS;
export const SPOT_SHEET_SLIDE_IN_DURATION_MS = MOUNT_SLIDE_CONFIG.duration;
// Tab-panel slide — matches DestinationSheet's own TAB_SLIDE_CONFIG (a plain tween, not the
// spring this used before switching to Reanimated): no overshoot on switching or settling.
const TAB_SLIDE_CONFIG = { duration: 220, easing: Easing.out(Easing.cubic) };
const HERO_H      = Math.round(H * 0.52);
// Only as tall as the title block it sits behind: at 400 (on a ~410 pt hero, with a flat 18% black layer over the
// whole photo as well) it darkened nearly the entire photo, so a photo brightened to the floor (IMAGES.md "Brightness")
// still read as dark in the hero — Mount Solitary's forest was almost black.
const GRAD_H_TOTAL = 300;
// Matches DestinationSheet's own hero gradient exactly (t^1.8 × 0.94 curve, sampled at 13
// points) — a real SVG gradient rather than a flat-opacity stripe, which used to band
// visibly where the flat rect's edge cut off.
const GRADIENT_STOPS = Array.from({ length: 13 }, (_, i) => {
  const t = i / 12;
  return { offset: t, opacity: +(t ** 1.5 * 0.92).toFixed(4) };
});
// The top fade: 0.4 black at the very top, gone by its bottom edge.
const TOP_FADE_STOPS = Array.from({ length: 7 }, (_, i) => {
  const t = i / 6;
  return { offset: t, opacity: +((1 - t) ** 1.6 * 0.4).toFixed(4) };
});
// Collapsed (bottom-screen carousel) always sits at exactly the screen's vertical midpoint —
// a fixed height, not one that hugs the carousel's own content — so its bottom edge stays
// flush just above the app's own Map/Explore/Profile tab bar.
const BOTTOM_TAB_H = Platform.OS === 'ios' ? 88 : 64;
const COLLAPSED_Y = H / 2;
const COMPACT_H   = Math.max(0, (H - BOTTOM_TAB_H) - COLLAPSED_Y);
const COLLAPSED_GAP = 12;    // breathing room between the collapsed card's bottom edge and the tab bar
// Peek — slid down further than collapsed, so only a thin strip of the hero image (with the
// spot's name) sticks up above the tab bar. Entered automatically (not by user drag) whenever
// the map itself is panned/zoomed, so the sheet gets out of the way while still showing what's
// selected. Identical mechanics to DestinationSheet's own peek.
const PEEK_STRIP_H = 90;
const PEEK_Y = Math.max(COLLAPSED_Y, (H - BOTTOM_TAB_H) - PEEK_STRIP_H);

// Carousel card metrics — one card centered, neighbors peeking on both sides.
const CARD_W    = W - 64;
const CARD_GAP  = 12;
const CARD_SNAP = CARD_W + CARD_GAP;
// Cards either side of the active one that are rendered for real (see the carousel's map below).
const CAROUSEL_WINDOW = 3;
// The sheet's first frames mount only the active card and its two neighbours (the slide-in is when the JS thread is busiest);
// the window widens to CAROUSEL_WINDOW once the slide is done.
const CAROUSEL_WINDOW_AT_MOUNT = 1;
// After the camera's zoom to the spot (it starts as the slide lands, ~0.45 s, and takes 0.5 s): widening mounts a few more
// cards, ~0.1 s of work that stalled the zoom when it ran alongside it.
const CAROUSEL_WIDEN_MS = 1000;
// The full-screen panels (hidden at half-screen) mount after the slide-in and the camera's zoom to the spot, not during
// either: mounting them is ~0.35 s of work, and when it ran as the slide landed (where the zoom starts) the card stayed
// blank and the camera stood still for over a second after a pin tap. Heading to full screen mounts them at once, a swipe
// up included (revealPanels; the hero's dark backdrop stands in until they arrive). Just after the zoom ends (~0.95 s), not
// later: a swipe up within the wait mounted them mid-swipe, so the sheet rose blank (the backdrop, white below) for a third
// of a second, and their mount's commit re-applied the carousel's fade as it was a moment before (a flash of the card).
const SPOT_PANEL_MOUNT_DELAY_MS = 950;
// Most clones of the spots at the other end on each side of the looping carousel (see extendedSpots); fewer when the
// destination has fewer spots.
const MAX_LOOP_CLONES = 6;
const SIDE_PAD  = (W - CARD_W) / 2;

// "Explore nearby" grid card — same square SpotCard, same width formula, as the destination
// sheet's "Popular Spots" row (see DestinationSheet's own GRID_CARD_W), so the two carousels match exactly.
const NEARBY_GRID_GAP = 14;
const NEARBY_MAX = 12;   // cards in the About tab's "Nearby spots" row
const NEARBY_CARD_W = (W - 32 - NEARBY_GRID_GAP) / 2;

// Visible gap (px) between a carousel card's title and its time/cost line: what the old fixed 5 px gap looked like under a
// 25 px title.
const CARD_TITLE_STAT_GAP = 8.6;

// Gap between the bottom of the card and its overlaid text.
const CARD_INFO_BOTTOM = 12;

// ── Carousel preview card (one per spot in the collapsed carousel) ───────────
function CarouselCard({ spot, isActive, onPress, onAddVisit, onAddVisitDetails, onRemoveVisit, gradId }: {
  spot: Spot; isActive: boolean; onPress: () => void;
  // Tapping the "Mark Visited" tag (unvisited spots only) marks the spot visited at once, with the "Add details · Undo"
  // bar (VisitToast); a long press opens its trip editor instead, for someone who wants to log the visit straight away.
  onAddVisit: () => void;
  onAddVisitDetails: () => void;
  // Tapping the green "Visited" tag un-marks the spot (see handleMarkVisited's visited branch).
  onRemoveVisit: () => void;
  // Unique PER RENDERED CARD (not just per spot) — the endless-scroll illusion renders
  // clones of the first/last spot alongside the real ones, so multiple simultaneously-
  // mounted cards can share the same spot.id. Reusing spot.id as the SVG gradient's <Defs>
  // id then collides across those instances, which silently breaks the gradient fill on
  // whichever card lost the collision — this is why it was "missing" on short carousels
  // (few real spots means clones are visible at the same time as the originals).
  gradId: string;
}) {
  // Own cache namespace (not the shared `spot_${id}` key other components use) — this
  // card's image now fills roughly the full card width, so it needs a much sharper source
  // than the smaller 400px thumbnails used elsewhere; a distinct key avoids reusing a
  // lower-res image that happened to get cached first under the shared key (e.g. a map pin
  // or search result thumbnail, both requested at ~120px).
  const cacheKey = `spotcard_${spot.id}`;
  const [nameH, setNameH] = useState(0);
  const [thumb, setThumb] = useState<string | null>(thumbCache.get(cacheKey) ?? null);
  const thumbWasCachedRef = useRef(thumbCache.has(cacheKey));
  // No photo to show at all (none exists, or none was found): a patterned field stands in for it, not the bare dark fill.
  const [noThumb, setNoThumb] = useState(false);
  useEffect(() => {
    if (thumbCache.has(cacheKey)) {
      thumbWasCachedRef.current = true;
      setThumb(thumbCache.get(cacheKey)!);
      return;
    }
    thumbWasCachedRef.current = false;
    setNoThumb(false);
    getOrFetchWikiThumbnail(cacheKey, thumbCache, spotPhotoTitle(spot), 960).then(u => { if (u) setThumb(u); else setNoThumb(true); });
  }, [spot.id]);
  const photoless = !thumb && (noThumb || NO_PHOTO.has(spotPhotoTitle(spot)));

  // The black scrim is as tall as the text block it sits behind — its measured height (nameH, the whole overlay: name,
  // time/cost and description), the overlay's bottom inset, and a short fade above the first line — so a card with a
  // short description gets a short scrim and one with a long description a tall one.
  const scrimH = nameH + CARD_INFO_BOTTOM + CARD_SCRIM_ABOVE;

  const isVisited  = useVisitIndex().isSpotVisited(spot.id);

  return (
    <Pressable
      style={[
        st.card,
        // Every card's border is tinted by its own visited status — same green as
        // cardVisitedTag when visited, neutral gray otherwise. No shadows: the cards sit flat.
        isVisited ? st.cardShadowVisited : st.cardShadowUnvisited,
        isActive && (isVisited ? st.cardActive : st.cardActiveUnvisited),
        { width: CARD_W, marginRight: CARD_GAP, height: '100%' },
      ]}
      onPress={onPress}
    >
      <View style={[st.cardInner, { flex: 1 }]}>
        {/* Image — taller now that the name lives on top of it instead of in their
            own row below, so the card doesn't grow overall despite the extra image height. */}
        <View style={st.cardImageWrap}>
          {photoless && <PatternPlaceholder seed={spot.id} idPrefix={`cardPat-${gradId}`} />}
          {thumb && (
            <FadeInImage instant={thumbWasCachedRef.current} subject={photoSubject(spotPhotoTitle(spot))} source={{ uri: thumb }} style={StyleSheet.absoluteFill} resizeMode="cover" />
          )}
          {/* Replaces the old always-present bookmark — a green tag only when actually
              visited, matching the "Visited" status pills used elsewhere in the app. */}
          {isVisited ? (
            <Pressable style={st.cardVisitedTag} onPress={onRemoveVisit} hitSlop={6}>
              <Check size={13} color="white" strokeWidth={3} />
              <Text style={st.cardVisitedTagTxt}>Visited</Text>
            </Pressable>
          ) : (
            <Pressable
              style={st.cardAddVisitTag}
              onPress={onAddVisit}
              onLongPress={onAddVisitDetails}
              hitSlop={6}
            >
              <Plus size={13} color="white" strokeWidth={3} />
              <Text style={st.cardAddVisitTagTxt}>Mark Visited</Text>
            </Pressable>
          )}
          {/* Bottom overlay: name, time/cost and the description, layered over the photo (which fills the whole card)
              on a black scrim that fades up from the bottom so the white text stays legible over any photo. */}
          <View pointerEvents="none" style={[st.cardImageGradWrap, { height: scrimH }]}>
            {/* keyed by its height: react-native-svg keeps its first size when the wrapper later grows */}
            <Svg key={scrimH} style={StyleSheet.absoluteFill}>
              <Defs>
                <SvgLinearGradient id={`cardGrad-${gradId}`} x1="0" y1="0" x2="0" y2="1">
                  {cardScrimStops(scrimH).map(({ offset, opacity }) => (
                    <Stop key={offset} offset={offset} stopColor="#000" stopOpacity={opacity} />
                  ))}
                </SvgLinearGradient>
              </Defs>
              <Rect x="0" y="0" width="100%" height="100%" fill={`url(#cardGrad-${gradId})`} />
            </Svg>
          </View>
          <View pointerEvents="none" style={st.cardImageInfo} onLayout={e => setNameH(e.nativeEvent.layout.height)}>
            <Text style={[st.cardName, cardNameSize(spot.name)]}>{breakNameLinesExact(spot.name, cardNameSize(spot.name).fontSize, cardNameW(), -0.3)}</Text>
            <View style={st.cardStatRow}>
              <View style={st.cardTimeRow}>
                <Clock size={12} color="white" strokeWidth={2.5} />
                <Text style={st.cardTimeTxt}>{formatVisitTime(spot.visitHoursMin, spot.visitHoursMax)}</Text>
              </View>
              <View style={st.cardStatDivider} />
              <View style={st.cardTimeRow}>
                <Text style={st.cardTimeTxt}>{formatSpotCost(spot)}</Text>
              </View>
            </View>
            <Text style={st.cardBio} numberOfLines={3}>{spot.bio}</Text>
          </View>
        </View>
      </View>
    </Pressable>
  );
}

// The at-a-glance cost. When the price does not fit its column on one line ("AUD 150 – 260"), the currency code goes on
// its own line above the numbers. Decided by measuring: an invisible single-line copy gives the text's natural width, and
// the column's own layout gives the room it has.
function CostValue({ spot }: { spot: Spot }) {
  const full = formatSpotCost(spot);
  const parts = splitSpotCost(spot);
  const [textW, setTextW] = useState(0);
  const [colW, setColW] = useState(0);
  const split = !!parts && textW > 0 && colW > 0 && textW > colW;
  return (
    <View style={st.costValWrap} onLayout={e => setColW(e.nativeEvent.layout.width)}>
      {/* The measuring copy is laid out in a wide box so its line is its natural width; that width comes from onTextLayout (a Text's
          own onLayout is clamped to the column, which is why a long price was truncated to "NZD 159 –…" and never split). */}
      <Text style={[st.glanceVal, st.costMeasure]} numberOfLines={1} onTextLayout={e => setTextW(e.nativeEvent.lines[0]?.width ?? 0)}>{full}</Text>
      {split ? (
        <>
          <Text style={st.glanceVal} numberOfLines={1}>{parts!.code}</Text>
          <Text style={st.glanceVal} numberOfLines={1}>{parts!.amount}</Text>
        </>
      ) : (
        <Text style={st.glanceVal} numberOfLines={1}>{full}</Text>
      )}
    </View>
  );
}

// The full-screen header's place line: the flag and country, then a divider and the destination (a standalone spot has
// none). When the whole line does not fit, the destination moves to a line of its own below; the divider stays after the country. Its
// width on one line is measured from an invisible copy laid out unconstrained; until a spot's copy is measured the line
// is drawn as one row. Its own component, so a measurement re-renders only this line.
function HeroPlaceMeta({ spot, destination }: { spot: Spot; destination?: Destination | null }) {
  const [natural, setNatural] = useState<{ id: string; w: number } | null>(null);
  const [avail, setAvail] = useState(0);
  const cc = spotCountryCode(spot);
  const country = (
    <>
      {!!cc && <CircleFlag countryCode={cc} size={13} ring ringWidth={1} />}
      <Text style={[st.heroMetaTxt, { marginLeft: 4 }]}>{spotCountry(spot)}</Text>
    </>
  );
  const oneLine = (
    <>
      {country}
      {!!destination && (
        <>
          <View style={st.heroMetaDivider} />
          <Text style={st.heroMetaTxt}>{destination.name}</Text>
        </>
      )}
    </>
  );
  const split = !!destination && natural?.id === spot.id && avail > 0 && natural.w > avail;
  return (
    <View onLayout={e => setAvail(e.nativeEvent.layout.width)}>
      {split ? (
        <View style={{ gap: 6 }}>
          <View style={st.heroMeta}>{country}<View style={st.heroMetaDivider} /></View>
          <Text style={st.heroMetaTxt}>{destination!.name}</Text>
        </View>
      ) : (
        <View style={st.heroMeta}>{oneLine}</View>
      )}
      {!!destination && (
        <View pointerEvents="none" style={st.heroMetaMeasure}>
          <View style={[st.heroMeta, { alignSelf: 'flex-start' }]} onLayout={e => setNatural({ id: spot.id, w: e.nativeEvent.layout.width })}>
            {oneLine}
          </View>
        </View>
      )}
    </View>
  );
}

// ── Main ─────────────────────────────────────────────────────────────────────
interface Props {
  spots: Spot[];
  focusSpotId: string;
  // The spots' destination — null for a STANDALONE spot, which has none. The sheet then names only the spot's country.
  destination?: Destination | null;
  // A standalone spot's carousel is every spot in its second-level administrative division (see MapScreen's near
  // context): the heading reads "SPOTS" over this name (the district) instead of a destination or country.
  nearLabel?: string;
  // The heading's eyebrow: "SPOTS" over a district, "NEAR" over the nearest destination (the fallback for a spot with no recorded district).
  nearEyebrow?: 'SPOTS' | 'NEAR';
  // `toCollapsed` is true when this fires from a swipe-down while the carousel itself was
  // collapsed (bottom-screen), so the caller can land the destination sheet underneath in
  // its own collapsed/bottom-screen view instead of the usual half-screen default. False
  // (or omitted) for the other dismiss path — the hero's back-pill, tapped while expanded.
  onClose: (toCollapsed?: boolean) => void;
  onExpand?: () => void;
  onCollapse?: () => void;
  onActiveSpotChange?: (spot: Spot) => void;
  // Reports how far the collapsed carousel's top edge sits from the very bottom of the
  // screen, so callers (the back-navigation pill) can sit exactly above it instead of
  // guessing a fixed offset that breaks if the carousel's measured height changes.
  onCollapsedTopChange?: (distanceFromBottom: number) => void;
  // Written to continuously (every frame the drag/settle animation moves, not just at snap
  // boundaries) with the exact "bottom" offset the back-to-destination pill should sit at
  // *right now* — identical mechanism and formula to DestinationSheet's own pillOffsetSV
  // reaction, now that slideAnim below is a Reanimated shared value too (see its own comment).
  // Replaces the old settle-only onCollapsedTopChange-driven retarget, which visibly lagged
  // behind the sheet's own drag.
  pillOffsetSV?: SharedValue<number>;
  // Which mounted sheet positions the back/X pills (navTransitions → pillOwnerFor): this sheet writes them only while
  // pillOwnerSV holds its pillOwnerId, so an incoming and an outgoing sheet never fight over them during a swap.
  pillOwnerSV?: SharedValue<number>;
  pillOwnerId?: number;
  // Set during a swap: the sheet that takes the pills over once this (outgoing) one has slid off, and the pills' fade-in.
  // The handover runs on the UI thread in this sheet's slide-finished callback, on the frame it ends.
  pillNextOwnerSV?: SharedValue<number>;
  pillHandoverSV?: SharedValue<number>;
  // How far this sheet is toward full screen (0 at half-screen or below, 1 at full), for the "← Destination" pill's fade.
  pillFullSV?: SharedValue<number>;
  // Fires on every snap transition — lets the caller know when this sheet is peeking (e.g.
  // to avoid re-triggering peek while already there). Identical to DestinationSheet's.
  onSnapStateChange?: (state: 'peek' | 'collapsed' | 'full') => void;
  // Bump this to imperatively drop the carousel to its "peek" state — a thin strip of the
  // active spot's hero image with its name, slid down further than collapsed. Used by the
  // parent when the user pans/zooms the map, so the sheet gets out of the way. No-ops if
  // already peeking or the sheet has been dismissed.
  peekSignal?: number;
  // The UI-thread peek: bumped by MapScreen the moment a map gesture starts, it drops the sheet to its bottom strip at
  // once (from half-screen or full), without waiting for a re-render of the map screen.
  peekSV?: SharedValue<number>;
  // Set by MapScreen to Date.now() on every camera event of a live map gesture. Zooming the map
  // with a finger resting on this sheet's strip used to be read as a swipe of the sheet itself —
  // the finger travels upward during a pinch-in — so lifting it snapped the sheet to half-screen.
  mapGestureAtSV?: SharedValue<number>;
  // True while the user is interacting with the map (fingers down and the map moving); a spot change or new sheet
  // during that interaction stays peeked. Read on the JS thread only.
  isMapInteracting?: () => boolean;
  // The OUTGOING copy of a sheet another sheet is replacing — see DestinationSheet.
  leaving?: boolean;
  // The live sheet itself becomes the outgoing sheet (MapScreen "Sheet swaps"): it slides off the bottom and calls
  // onExited, instead of a fresh outgoing copy being mounted to do it.
  leaveNow?: boolean;
  onExited?: () => void;
  enterFromPrevious?: boolean;   // this sheet replaces another one that was showing: start where it rested, not below the screen
  isPressBlocked?: () => boolean;   // a press that is really a finger of a map gesture (see MapScreen.pressBlocked)
  // Increments when the parent is about to close this sheet (the back pill's X): slide it off
  // the bottom of the screen first, so it leaves rather than vanishing. Parent then unmounts it.
  exitSignal?: number;
  // The UI-thread exit: bumping this slides the sheet out at once, with no re-render of it, and onExitDone runs when it
  // has finished (see MapScreen.closeWithSheetExit).
  exitSV?: SharedValue<number>;
  onExitDone?: () => void;
  // "Grid view" — swaps this carousel for the destination sheet's full-screen Spots grid,
  // which is often easier to scan than swiping card-by-card.
  onGoToList?: () => void;
  // Tapping the carousel's destination title goes back to that destination's sheet (it replaces the "← Destination" pill).
  onTitlePress?: () => void;
  // Bump this to imperatively collapse from the parent — used by the shared back pill's
  // down-arrow while this sheet is full-screen (the hero's own close button was removed in
  // favor of that pill, same as DestinationSheet).
  collapseSignal?: number;
}

function SpotSheet({
  spots, focusSpotId, destination, nearLabel, nearEyebrow, onClose, onExpand, onCollapse, onActiveSpotChange, onCollapsedTopChange,
  pillOffsetSV, pillOwnerSV, pillOwnerId, pillNextOwnerSV, pillHandoverSV, pillFullSV, onSnapStateChange, peekSignal, peekSV, exitSignal, exitSV, onExitDone, mapGestureAtSV, isMapInteracting, isPressBlocked, enterFromPrevious, leaving, leaveNow, onExited, onGoToList, onTitlePress, collapseSignal,
}: Props) {
  const insets       = useSafeAreaInsets();
  const saveSpotVisited = useStore(s => s.saveSpotVisited);
  const updateSpot   = useStore(s => s.updateSpot);
  const unsaveSpot   = useStore(s => s.unsaveSpot);
  const unvisitSpot  = useStore(s => s.unvisitSpot);

  // ── Which spot is focused in the carousel ────────────────────────────────────
  const initialIndex = useMemo(
    () => Math.max(0, spots.findIndex(s => s.id === focusSpotId)),
    [focusSpotId, spots],
  );
  const [activeIndex, setActiveIndex] = useState(initialIndex);
  // Render-phase sync ("adjusting state when a prop changes"), not a useEffect — a NEW spot
  // tapped on the map while this sheet is already open changes focusSpotId on an EXISTING
  // instance (no remount), and updating activeIndex from an effect landed one render late:
  // the collapsed carousel briefly showed the PREVIOUS spot as active (its card highlighted,
  // "X/Y" counter unchanged) before snapping to the right one on the next frame — exactly the
  // "shows stale state, then spins to the right spot" complaint. Setting it here instead lands
  // in the SAME commit as the prop change, so activeIndex (and everything derived from it,
  // like isActive highlighting and the counter) is never stale. The actual scroll animation
  // still can't happen here — imperative ScrollView calls stay in the effect below — but that
  // scroll catching up visually a moment later reads as an intentional glide, not a glitch,
  // once the CONTENT is already correct from the first frame.
  const [syncedFocusSpotId, setSyncedFocusSpotId] = useState(focusSpotId);
  if (focusSpotId !== syncedFocusSpotId) {
    setSyncedFocusSpotId(focusSpotId);
    setActiveIndex(initialIndex);
  }
  const activeSpot = spots[activeIndex] ?? spots[0];

  // `savedSpot` is the spot's own record (its own trips and rating) — the only thing this sheet
  // writes. A spot is also visited when a destination trip ticked it (see utils/visitStatus.ts).
  const savedSpot   = useStore(s => s.savedSpots[activeSpot.id]);
  const visitIndex  = useVisitIndex();
  const isVisited   = visitIndex.isSpotVisited(activeSpot.id);

  // Derive visits from the store, carrying the old single visitDate/notes/photos fields onto a
  // synthesized legacy entry so a pre-redesign spot visit still shows its content as its own
  // module — editing it migrates those fields onto a real Visit the first time it's saved.
  // Identical mechanism to DestinationSheet's/CountrySheet's own localVisits. Gated on
  // visitDate specifically (not notes/photos alone) — same as the other two levels.
  const localVisits: Visit[] = useMemo(() => savedSpot?.visits
    ?? (savedSpot?.visitDate
      ? [{ id: 'legacy', startDate: savedSpot.visitDate, photos: savedSpot.photos, notes: savedSpot.notes }]
      : []), [savedSpot]);

  // Saves one visit module — appends a brand new one ('new') or replaces just the matching id
  // in place. Identical mechanism to DestinationSheet's/CountrySheet's own handleSaveVisitModule.
  const handleSaveVisitModule = useCallback((v: Visit) => {
    // Opened straight into the editor (a long press on "Mark Visited"), the spot gets its record here, on a genuine save;
    // after a one-tap Mark Visited it already has one.
    if (!savedSpot) saveSpotVisited(activeSpot.id, activeSpot.destinationId);
    setRevealVisit(true);
    const base = localVisits.filter(x => x.id !== 'legacy');
    const idx  = base.findIndex(x => x.id === v.id);
    const updated = idx >= 0 ? base.map(x => x.id === v.id ? v : x) : [...base, v];
    updated.sort((a, b) => b.startDate.localeCompare(a.startDate));
    updateSpot(activeSpot.id, { visits: updated, visitDate: updated[0]?.startDate });
  }, [savedSpot, localVisits, activeSpot.id, activeSpot.destinationId, saveSpotVisited, updateSpot]);

  // Removing a trip leaves the spot visited, even its last one: being there is marked on its own now ("Mark Visited"), and
  // a trip is only its details. Un-visiting is the "Visited" pill.
  const handleDeleteVisitModule = useCallback((id: string) => {
    if (!savedSpot) return;
    const updated = localVisits.filter(v => v.id !== id);
    // The rating goes with the last visit: it is only shown, and set, alongside visits (My Rating, the visit editor), so a
    // rating left behind would be one nothing shows or can change.
    updateSpot(activeSpot.id, { visits: updated, visitDate: updated[0]?.startDate, ...(updated.length ? {} : { rating: undefined }) });
  }, [savedSpot, localVisits, activeSpot.id, updateSpot]);

  const carouselRef = useRef<ScrollView>(null);
  const scrollRef    = useRef<GHScrollView>(null);
  // The About panel's own "NEARBY" horizontal ScrollView — registered below via
  // requireExternalGestureToFail so a swipe that starts on that carousel scrolls it instead of
  // paging the tab bar (mirrors DestinationSheet's own aboutHlScrollRef/"Popular Spots" carousel).
  // Must be the GH-aware ScrollView, not the plain RN one — requireExternalGestureToFail only
  // recognizes gesture-handler-managed native views (DestinationSheet's own equivalent ref is
  // GH's ScrollView for the same reason).
  const nearbyHlScrollRef = useRef<GHScrollView>(null);
  // The About tab's "Nearby spots" row: the NEAREST few of the other spots, not all of them. Every card is a photo card,
  // and rendering a big destination's whole list (Sydney: 83 cards) took ~400 ms in the moments after the sheet opened,
  // which is what made its slide-in stutter in crowded areas. "See all" still opens the full carousel.
  const nearbySpots = useMemo(() => {
    const a = activeSpot.coordinates, k = Math.cos((a.latitude * Math.PI) / 180);
    const d2 = (s: Spot) => { const dx = (s.coordinates.longitude - a.longitude) * k, dy = s.coordinates.latitude - a.latitude; return dx * dx + dy * dy; };
    return spots.filter(s => s.id !== activeSpot.id).sort((x, y) => d2(x) - d2(y)).slice(0, NEARBY_MAX);
  }, [spots, activeSpot]);
  // Endless-scroll illusion: clones of the last few spots are prepended and clones of the first few
  // appended, so scrolling past either real end reveals cards that look identical to wrapping around — then the moment a
  // clone settles, we silently (non-animated) reposition to the matching real card, which is imperceptible since the two
  // render identically. The jump only comes once a slide has fully stopped (about a second after the release), so each
  // side carries up to six clones, a whole copy of the list when it is shorter: with two, a second or third quick swipe past
  // the wrap ran off the end of the content, bounced back on empty space and only went through once the jump had happened.
  // Only worth doing with 2+ spots.
  const loopOffset = spots.length > 1 ? Math.min(spots.length, MAX_LOOP_CLONES) : 0;
  const extendedSpots = useMemo(() => {
    if (spots.length <= 1) return spots.map((s, i) => ({ spot: s, realIndex: i }));
    const n = spots.length, at = (i: number) => ((i % n) + n) % n, c = Math.min(n, MAX_LOOP_CLONES);
    return [
      ...Array.from({ length: c }, (_, k) => { const r = at(k - c); return { spot: spots[r], realIndex: r }; }),
      ...spots.map((s, i) => ({ spot: s, realIndex: i })),
      ...Array.from({ length: c }, (_, k) => { const r = at(k); return { spot: spots[r], realIndex: r }; }),
    ];
  }, [spots]);
  // How many cards apart two spots are going round the loop, so a clone counts as near the spot it copies.
  const loopDistance = (a: number, b: number) => {
    const n = spots.length, d = Math.abs(a - b) % Math.max(1, n);
    return loopOffset ? Math.min(d, n - d) : d;
  };
  const [activeTab, setActiveTab] = useState<'visit' | 'about'>('visit');
  // Drives the standalone per-visit edit sheet for BOTH creating a new visit module ('new') and
  // editing one specific existing module (the Visit object) — identical mechanism to
  // DestinationSheet's/CountrySheet's own editingVisitModule.
  const [editingVisitModule, setEditingVisitModule] = useState<Visit | 'new' | null>(null);
  // Set by a trip's Save — once the sheet has its My Visit tab, it switches there and opens fully, so
  // the saved trip is what's showing as the editor slides away (see the effect by snapToFullRef).
  const [revealVisit, setRevealVisit] = useState(false);
  // Which visit's full photo set is open in the standalone gallery page — read-only, separate
  // from editingVisitModule.
  const [galleryVisit, setGalleryVisit] = useState<Visit | null>(null);

  // Tab slide position: 0 = visit tab, -W = about tab. A Reanimated shared value (not core
  // Animated) — matches DestinationSheet's own tabSlideAnim exactly, including dropping the
  // spring this used before migration for the same plain-tween, no-overshoot feel SNAP_CONFIG
  // already gives the sheet's own position (see that migration's own reasoning).
  const tabSlideAnim    = useSharedValue(0);
  const scrollYSV    = useSharedValue(0);
  const scrollAnimRef = useAnimatedRef<any>();
  // Each tab's own scroll position (useTabScrollMemory); tabPinYSV is the scroll at which the hero has scrolled away and the
  // tab bar pins (compactBarStyle's `at`).
  const tabPinYSV = useSharedValue(0);
  tabPinYSV.value = (HERO_H - insets.bottom) - 24 - (insets.top + 6 + 36);
  const tabScroll = useTabScrollMemory({ count: 2, slide: tabSlideAnim, width: W, scrollY: scrollYSV, scrollRef: scrollAnimRef, pinY: tabPinYSV });
  const panelShiftVisit = usePanelShift(tabScroll, scrollYSV, 0);
  const panelShiftAbout = usePanelShift(tabScroll, scrollYSV, 1);
  const activeTabRef    = useRef<'visit' | 'about'>('visit');
  const tabSwipeBaseRef = useSharedValue(0);
  const tabIndicatorLeft = useAnimatedStyle(() => ({
    left: `${interpolate(tabSlideAnim.value, [-W, 0], [50, 0], Extrapolation.CLAMP)}%` as `${number}%`,
  }));
  // The track's height follows the tab showing — [My Visit, About] — easing between them with the
  // slide. Without it the track took the taller tab's height, so a short My Visit (one small trip
  // card) sat over a large empty space left by About.
  const panelHeightsSV = useSharedValue<[number, number]>([0, 0]);
  const measurePanel = useCallback((index: 0 | 1, h: number) => {
    const cur = panelHeightsSV.value;
    if (!h || Math.abs(cur[index] - h) < 1) return;
    panelHeightsSV.value = index === 0 ? [h, cur[1]] : [cur[0], h];
  }, []);
  const slideTrackStyle = useAnimatedStyle(() => {
    const [hVisit, hAbout] = panelHeightsSV.value;
    if (!hVisit || !hAbout) return { height: undefined };   // until both are measured
    const t = Math.max(0, Math.min(1, -tabSlideAnim.value / W));
    // While the tabs slide each panel keeps its own position (useTabScrollMemory), so the track holds room for both and the
    // page never moves (it followed the slide's height before, dragging a scrolled page up); it changes once the slide lands.
    if (t === 0) return { height: hVisit };
    if (t === 1) return { height: hAbout };
    return { height: Math.max(hVisit + trackRoom(tabScroll, scrollYSV, 0), hAbout + trackRoom(tabScroll, scrollYSV, 1)) };
  });
  const slideRowStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: tabSlideAnim.value }],
  }));

  const switchTabRef = useRef<(tab: 'visit' | 'about') => void>(() => {});
  switchTabRef.current = (newTab: 'visit' | 'about') => {
    if (activeTabRef.current === newTab) return;
    activeTabRef.current = newTab;
    setActiveTab(newTab);
    runOnUI(tabScroll.begin)();
    const idx = newTab === 'visit' ? 0 : 1;
    tabSlideAnim.value = withTiming(newTab === 'visit' ? 0 : -W, TAB_SLIDE_CONFIG, finished => { if (finished) tabScroll.land(idx); });
  };
  const setActiveTabJS = useCallback((tab: 'visit' | 'about') => {
    activeTabRef.current = tab;
    setActiveTab(tab);
  }, []);
  // Marked 'worklet' — its only call site is inside tabSwipeGesture's onFinalize below, which
  // runs as a genuine UI-thread worklet (no `.runOnJS(true)` on this gesture). A plain JS
  // function referenced by name from inside a worklet isn't automatically workletized just
  // because the CALLING code is — Reanimated's babel plugin only auto-workletizes the gesture
  // callbacks themselves, not other functions they happen to call — so without this directive
  // calling it threw "Tried to synchronously call a non-worklet function on the UI thread."
  //
  // Snaps toward tabSlideAnim's own CURRENT value, never activeTabRef.current — a plain ref
  // read from inside a UI-thread worklet can hold a stale snapshot (see tabSwipeGesture's own
  // onEnd comment below), and this one fires on every vertical scroll of the tab content: a
  // scroll drag always fails this Pan via failOffsetY, so onFinalize(success=false) calls this
  // on virtually every scroll gesture. A stale 'visit' snapshot was yanking the sheet back to
  // My Visit the instant someone scrolled the About panel, even though tabSlideAnim itself
  // (a real shared value, always live) was already sitting correctly at -W. Deriving the
  // target from tabSlideAnim.value instead makes this a true no-op whenever nothing actually
  // moved, and still syncs the JS-side tab state afterward in case a genuine cancelled
  // mid-drag left tabSlideAnim partway between the two sides.
  //
  // Declared AFTER setActiveTabJS on purpose — this worklet captures setActiveTabJS by
  // reference at creation time, and referencing a `const` before its own initializer (even
  // just to close over it, never mind calling it) throws through the TDZ the moment
  // Reanimated's babel plugin serializes the closure, surfacing as "Cannot read property
  // '__remoteFunction' of undefined" the first time onFinalize ran this.
  const snapTabToNearest = () => {
    'worklet';
    const nearest: 'visit' | 'about' = tabSlideAnim.value > -W / 2 ? 'visit' : 'about';
    const nIdx = nearest === 'visit' ? 0 : 1;
    tabSlideAnim.value = withTiming(nearest === 'visit' ? 0 : -W, TAB_SLIDE_CONFIG, finished => { if (finished) tabScroll.land(nIdx); });
    runOnJS(setActiveTabJS)(nearest);
  };
  // A real UI-thread worklet now (no `.runOnJS(true)`) — matches DestinationSheet's own
  // tabSwipeGesture exactly. onUpdate mutates tabSlideAnim directly with zero JS-thread hop
  // per frame; runOnJS is used only for the two JS-side effects at onEnd (updating React
  // state), not for the per-frame drag itself — this is the distinction that keeps it safe:
  // the earlier native crash (see the vertical `pan` gesture's own comment) came from wrapping
  // an entire per-frame callback in `runOnJS(freshClosure)(args)`, not from worklets that
  // directly write shared values and call runOnJS sparingly for discrete outcomes.
  // True only once onUpdate has actually run at least once for the CURRENT touch — lets
  // onFinalize tell "a drag that genuinely moved the tab strip" apart from "a touch that never
  // engaged", same distinction the vertical `pan` gesture's own dragEngagedSV draws.
  const tabDragEngagedSV = useSharedValue(false);
  const tabSwipeGesture = Gesture.Pan()
    .activeOffsetX([-12, 12])
    .failOffsetY([-10, 10])
    .onStart(() => {
      tabScroll.begin();
      tabSwipeBaseRef.value = tabSlideAnim.value;
      tabDragEngagedSV.value = false;
    })
    .onUpdate(e => {
      tabDragEngagedSV.value = true;
      tabSlideAnim.value = Math.max(-W, Math.min(0, tabSwipeBaseRef.value + e.translationX));
    })
    .onEnd(e => {
      const projected = tabSwipeBaseRef.value + e.translationX;
      // Nearest tab by raw dragged position, unless a decisive fling overrides it to step
      // exactly one tab further in the fling direction — matches DestinationSheet's own
      // tabSwipeGesture. The PREVIOUS version only special-cased a fast LEFTWARD fling
      // (`velocityX < -400`) forcing 'about', with no symmetric case for a fast RIGHTWARD
      // fling forcing 'visit' — swiping from 'about' back to 'visit' had no velocity assist
      // at all and required dragging past the exact halfway point every time, which is what
      // read as "sticky" in that direction. `Math.abs(e.velocityX) > 400` now catches a
      // decisive fling in EITHER direction equally.
      let goTo: 'visit' | 'about' = projected < -W / 2 ? 'about' : 'visit';
      if (Math.abs(e.velocityX) > 400) {
        // Derived from tabSwipeBaseRef (this gesture's own recorded start position), not
        // activeTabRef.current — matches DestinationSheet's own onEnd reasoning: a plain ref
        // read from a UI-thread worklet can be stale on a quick second swipe fired before the
        // previous swipe's JS-thread update had landed.
        const curIdx: 0 | 1 = tabSwipeBaseRef.value < -W / 2 ? 1 : 0; // 0 = visit, 1 = about
        const dir = e.velocityX < 0 ? 1 : -1;
        const targetIdx = Math.max(0, Math.min(1, curIdx + dir));
        goTo = targetIdx === 0 ? 'visit' : 'about';
      }
      const goIdx = goTo === 'visit' ? 0 : 1;
      tabSlideAnim.value = withTiming(goTo === 'visit' ? 0 : -W, TAB_SLIDE_CONFIG, finished => { if (finished) tabScroll.land(goIdx); });
      // Always sync JS state rather than trying to skip a no-op by comparing against
      // activeTabRef.current here — a plain JS ref read from inside a UI-thread worklet can
      // hold a stale snapshot (refs aren't live-synced across the JS/UI boundary the way a
      // shared value is). setActiveTabJS is a harmless no-op if the tab hasn't changed.
      runOnJS(setActiveTabJS)(goTo);
    })
    // Mirrors the old onPanResponderTerminate — if the gesture gets cancelled/interrupted
    // rather than ending cleanly, still settle the tab rather than leaving it mid-drag. Gated
    // on tabDragEngagedSV: without this, EVERY failed gesture called snapTabToNearest — which
    // includes a plain tap on one of the tab bar's own Pressable buttons, since that Pressable
    // sits inside this gesture's detection area and the tap itself is "a touch that failed to
    // become a pan". snapTabToNearest read tabSlideAnim.value to decide the target, but the
    // Pressable's onPress had *just* kicked off its own withTiming animation toward the OTHER
    // tab a moment earlier in the same event — reading the shared value before that animation
    // had advanced saw it still near its old position and "corrected" the tap right back to
    // the tab the user was leaving, immediately after switchTabRef had set the new one. That
    // read this exact bug: the color flip looked like it silently reverted, and only a SECOND
    // tap (now racing against an already-in-flight animation closer to its target) landed on
    // the right side. A tap that never dragged never touched tabSlideAnim, so there is nothing
    // for this gesture to correct — only a genuinely engaged, then-interrupted drag should.
    .onFinalize((_, success) => {
      if (!success && tabDragEngagedSV.value) snapTabToNearest();
    })
    // Without this, this Pan and the content ScrollView's own native gesture are exclusive —
    // whichever the touch system picks first wins outright, which is what made the tab swipe
    // feel sticky/unreliable (a swipe that also brushed vertically often lost the race to the
    // ScrollView entirely, or got stuck in a pending state neither gesture resolved cleanly).
    // Registering them as simultaneous lets both recognize together, exactly like
    // DestinationSheet's own tabSwipeGesture.
    .simultaneousWithExternalGesture(scrollRef)
    // The About panel's "NEARBY" row is the exception: a horizontal drag starting on it should
    // only scroll that carousel, not also page the tab bar. Requiring its own native scroll to
    // fail first means this Pan never activates for touches beginning there.
    .requireExternalGestureToFail(nearbyHlScrollRef);

  // The hero and peek photos are <EntityPhoto> elements keyed on the active spot (see EntityPhoto.tsx): the URL is
  // derived from that spot's own cache key so it can't be another spot's, and loading it never re-renders this
  // sheet. getOrFetchWikiThumbnail (rather than a bare fetchWikiThumbnail) shares whatever request a pin-tap
  // prefetch already kicked off.
  const activePhotoKey = `spot_${activeSpot.id}`;
  const loadActivePhoto = () => getOrFetchWikiThumbnail(activePhotoKey, photoCache, spotPhotoTitle(activeSpot), HEADER_PX);
  // The carousel card's photo (960 px, CarouselCard), already loaded by the time the sheet is swiped up: the hero shows
  // it while its own full-size copy (a separate, larger download) loads, rather than the blurhash.
  const activeCardPhoto = thumbCache.get(`spotcard_${activeSpot.id}`);
  // And the full-size copy itself is fetched once a card has been the active one for a moment, so a swipe up usually
  // finds it ready. Not for every card swiped past: only one the user stops on.
  useEffect(() => {
    const t = setTimeout(() => {
      loadActivePhoto().then(u => { if (u) ExpoImage.prefetch(u, 'memory-disk').catch(() => {}); });
    }, HERO_PREFETCH_SETTLE_MS);
    return () => clearTimeout(t);
  }, [activeSpot.id]);

  // Reset tab whenever the focused spot changes. (This used to sit at the end of the photo effect, after an early
  // return for a cached photo — so the tab only reset when the photo happened not to be cached.)
  useEffect(() => {
    activeTabRef.current = 'visit';
    setActiveTab('visit');
    tabSlideAnim.value = 0;
  }, [activeSpot.id]);

  // ── Unified sheet: three snap points ─────────────────────────────────────────
  const snapStateRef = useRef<'peek' | 'collapsed' | 'full'>('collapsed');
  // Shared-value mirror of snapStateRef, readable from the UI-thread gesture worklet below —
  // a plain ref can't be read reliably from a worklet (see the tab gesture's own comment on
  // why). Matches DestinationSheet's own snapStateSV.
  const exitingSV    = useSharedValue(false);   // set as the UI-thread exit starts: a peek must not cancel it
  const snapStateSV  = useSharedValue<'peek' | 'collapsed' | 'full'>('collapsed');
  // React-state mirror too, for the one spot in the JSX below that needs to actually
  // RE-RENDER when the snap state changes (a plain ref/shared-value read at render time
  // doesn't trigger a re-render on its own). Set alongside the other two at every assignment.
  const [snapStateReact, setSnapStateReact] = useState<'peek' | 'collapsed' | 'full'>('collapsed');
  // The whole sheet position/drag system is Reanimated now (shared values + Gesture Handler
  // worklets), matching DestinationSheet's own slideAnim exactly — see the `pan` gesture's own
  // comment for why this is safe despite this file's documented history of a native crash from
  // an EARLIER, different worklet pattern. This directly replaced the pillTargetForPos/
  // syncPillToDragPos/timingPillToPos/pillTransitionToken machinery that used to live here: that
  // whole apparatus existed only to keep a Reanimated pill in sync with a core-Animated
  // slideAnim by hand (a JS-thread listener was too throttled, so it was replaced turn-by-turn
  // with matching duration/curve pairs and a token to guard stale completions) — once slideAnim
  // is itself a Reanimated shared value, the pill can just react to it directly (see the
  // useAnimatedReaction below), the same way DestinationSheet's own pill always has.
  const slideAnim    = useSharedValue(enterFromPrevious ? (sheetPose.get() ?? CLOSE_POS) : CLOSE_POS);
  const lastPos      = useSharedValue(0);
  // Worklet-readable scroll offset, for the drag gesture's full-screen capture gate (only let
  // a downward drag pull the sheet once its inner ScrollView is already at top) — a plain ref
  // can't be read reliably from a UI-thread worklet (see the tab gesture's own comment on why).

  // COLLAPSED_Y is a plain module constant (this sheet's carousel is always exactly
  // half-screen, never a dynamically measured height the way DestinationSheet's collapsed card
  // can grow) — no need for a ref/shared-value wrapper around it.
  // Half-screen ↔ full-screen is a CROSS-FADE, not a reveal: the carousel stays put on the
  // sheet (it used to translate up at twice the sheet's speed, uncovering the full content
  // underneath like a lifting curtain) and fades out over the first part of the climb while
  // the full content fades in over the same stretch (contentOpacityStyle) — done by
  // FULL_FADE_END_Y, 60% of the way from half-screen to full.
  const FULL_FADE_END_Y = COLLAPSED_Y - (COLLAPSED_Y - FULL_POS) * 0.6;
  // Carousel content fades out / peek strip fades in over the same [collapsed, peek] range,
  // so the two never overlap mid-transition — mirrors DestinationSheet's own compactAnimStyle
  // / peekAnimStyle opacity pair. Above collapsed, the full-screen cross-fade above.
  // 1 while the sheet is sliding in from below on its way to half-screen, or sliding off the bottom on a close/back/leave: it then passes through the peek zone, where the
  // peek strip would show and fade out again on the way up (and the carousel fade in). An opening slide shows the
  // carousel throughout instead; the strip is for a sheet dropped to peek.
  const hidePeekSV = useSharedValue(leaving ? 0 : 1);
  // Cleared when the opening slide lands (transitionTo's 'mount' animation), never by watching the position: a watcher
  // re-registered on a re-render at half-screen and cleared it just as a close began, showing the strip on the way down.
  const carouselOpacityStyle = useAnimatedStyle(() => ({
    opacity: hidePeekSV.value === 1 ? 1 : slideAnim.value <= COLLAPSED_Y
      ? interpolate(slideAnim.value, [FULL_FADE_END_Y, COLLAPSED_Y], [0, 1], Extrapolation.CLAMP)
      : interpolate(slideAnim.value, [COLLAPSED_Y, PEEK_Y], [1, 0], Extrapolation.CLAMP),
  }));
  const peekOpacityStyle = useAnimatedStyle(() => ({
    opacity: hidePeekSV.value === 1 ? 0 : interpolate(slideAnim.value, [COLLAPSED_Y, PEEK_Y], [0, 1], Extrapolation.CLAMP),
  }));
  const backdropStyle = useAnimatedStyle(() => ({
    opacity: interpolate(slideAnim.value, [FULL_POS, COLLAPSED_Y], [1, 0], Extrapolation.CLAMP),
  }));
  // Shared by both st.sheet and its drop-shadow twin (sheetShadow) below — same style object
  // applied to two views, matching DestinationSheet's own sheetAnimStyle.
  const sheetAnimStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: slideAnim.value }],
  }));
  // Hides the hero/scrollable content (st.sheet's own children) the instant the sheet passes
  // collapsed, heading toward peek. st.sheet keeps translating with slideAnim the whole way
  // (sheetAnimStyle, above) — including through the collapsed→peek range, where the carousel
  // and peek strip are meant to be the ONLY visible things, cross-fading against each other
  // (carouselOpacityStyle/peekOpacityStyle). Without this, st.sheet's own hero — still fully
  // opaque and still moving underneath — showed through the carousel the moment its opacity
  // dropped below 1 mid-swipe: the hero's own (much larger, differently-positioned) name text
  // and "Add Visit" pill bled through at whatever position the still-sliding sheet had reached,
  // reading as a garbled double-exposure rather than a clean carousel↔peek crossfade. Full→
  // collapsed is untouched — carousel is already opaque (1) for that whole range regardless
  // (carouselOpacityStyle's input range starts at COLLAPSED_Y), so the hero being visible
  // underneath there was never actually visible anyway; this only needed to kick in from
  // COLLAPSED_Y onward.
  // Toward full-screen, fades in over the same stretch the carousel fades out (FULL_FADE_END_Y).
  const contentOpacityStyle = useAnimatedStyle(() => ({
    opacity: interpolate(slideAnim.value, [FULL_FADE_END_Y, COLLAPSED_Y], [1, 0], Extrapolation.CLAMP),
  }));

  // Continuously writes the back-to-destination pill's target "bottom" offset as slideAnim
  // moves — same 3-point breakpoint formula DestinationSheet's own pillOffsetSV reaction uses.
  // Written directly to the shared value passed in via pillOffsetSV — no runOnJS/JS-thread hop
  // at all, since both this sheet and the pill are UI-thread Reanimated values now, which is
  // what keeps the pill's glide exactly as smooth as the sheet's own.
  useAnimatedReaction(
    () => [slideAnim.value, scrollYSV.value, pillOwnerSV?.value ?? 0] as const,
    ([value, scrollY]) => {
      if (pillOwnerSV && pillOwnerSV.value !== pillOwnerId) return;   // another sheet owns the pills (see pillOwnerSV)
      // The "← Destination" pill fades out over the first part of the slide up to full screen (MapScreen's upPillBackStyle).
      if (pillFullSV) pillFullSV.value = interpolate(value, [FULL_POS, COLLAPSED_Y], [1, 0], Extrapolation.CLAMP);
      if (!pillOffsetSV) return;
      const PILL_H = 36;
      const SCREEN_H = H - BOTTOM_TAB_H;
      // While full-screen, the pill tracks scroll 1:1, sliding up and off the top edge as
      // the user scrolls down — same as any other piece of header content, rather than
      // staying pinned at a fixed screen position while the hero scrolls away underneath it.
      // scrollYSV is already clamped to >= 0 by bounces={false} on this ScrollView. See
      // DestinationSheet's own identical reaction for the fuller writeup.
      // Fixed at full-screen (Spotify-style): it sits in the compact title bar once the header has scrolled away.
      const FULL_TOP_ABS = FULL_POS + (insets.top + 6);
      const FULL_TARGET = SCREEN_H - FULL_TOP_ABS - PILL_H;
      const COLLAPSED_PILL_GAP = 16;
      const COLLAPSED_TOP_ABS = COLLAPSED_Y - COLLAPSED_PILL_GAP - PILL_H;
      const COLLAPSED_TARGET = SCREEN_H - COLLAPSED_TOP_ABS - PILL_H;
      const PEEK_TOP_ABS = PEEK_Y - COLLAPSED_PILL_GAP - PILL_H;
      const PEEK_TARGET = SCREEN_H - PEEK_TOP_ABS - PILL_H;
      pillOffsetSV.value = pillBottomForSheet(
        value,
        { fullY: FULL_POS, collapsedY: COLLAPSED_Y, peekY: PEEK_Y, closeY: CLOSE_POS },
        { full: FULL_TARGET, collapsed: COLLAPSED_TARGET, peek: PEEK_TARGET },
      );
    },
    [insets.bottom, insets.top],
  );
  // The outgoing sheet's slide has finished: if it still holds the pills, pass them to the sheet now resting in its place
  // (pillNextOwnerSV) and fade them in there. On the UI thread, so the pills reappear the frame the slide ends rather than
  // after the next React render.
  const handOverPills = () => {
    'worklet';
    if (!pillOwnerSV || !pillNextOwnerSV || pillOwnerSV.value !== pillOwnerId || !pillNextOwnerSV.value) return;
    pillOwnerSV.value = pillNextOwnerSV.value;
    if (pillHandoverSV) { pillHandoverSV.value = 0; pillHandoverSV.value = withTiming(1, { duration: 160 }); }
  };

  // ── Sheet position: one authority ─────────────────────────────────────────────────────────────────────
  // Same design as DestinationSheet (see the long comment there): snapStateRef / snapStateSV hold the snap this
  // sheet is meant to be in, and every position change except the user's own finger drag goes through
  // transitionTo. Focusing another spot used to call snapToCollapsed unconditionally, which pulled the sheet up
  // to half-screen in the middle of a map gesture that was holding it peeked.
  const closingRef = useRef(false);
  const transitionToRef = useRef<(next: 'peek' | 'collapsed' | 'full', reason: string) => void>(() => {});
  // Full-screen panels mount a moment after the sheet does, or at once on heading to full — see
  // useDeferredMount.
  // Not once the sheet is leaving (leaveNow, leaving): its deferred work (panels, carousel widening) landed on the next
  // sheet's slide-in ("Grid view" a second after opening a spot: two 50-85 ms renders under the destination sheet's rise).
  const [panelsReady, revealPanels] = useDeferredMount(SPOT_PANEL_MOUNT_DELAY_MS, false, !!leaveNow || !!leaving);
  // Set once an upward drag has asked for the full-screen content (see the pan's onUpdate), so it asks only once per drag.
  const revealAskedSV = useSharedValue(false);
  const [carouselWindow, setCarouselWindow] = useState(CAROUSEL_WINDOW_AT_MOUNT);
  useEffect(() => {
    if (leaveNow || leaving) return;
    const t = setTimeout(() => setCarouselWindow(CAROUSEL_WINDOW), CAROUSEL_WIDEN_MS);
    return () => clearTimeout(t);
  }, [leaveNow, leaving]);
  // Scrolls the content back to its top on the UI thread, over a fixed 220ms — finishing before the sheet settles at
  // half-screen (SNAP_CONFIG, 280ms), so it never still looks like it's scrolling once the sheet has landed. (The
  // ScrollView's own animated scrollTo has a fixed, longer duration of its own.)
  const scrollResetSV = useSharedValue(-1);   // -1: idle
  useAnimatedReaction(() => scrollResetSV.value, y => { if (y >= 0) scrollTo(scrollAnimRef, 0, y, false); });
  const resetScrollToTop = () => {
    const y0 = scrollYSV.value;
    if (y0 <= 0) return;
    scrollResetSV.value = y0;
    scrollResetSV.value = withTiming(0, { duration: 220, easing: Easing.out(Easing.cubic) }, () => { scrollResetSV.value = -1; });
    // Safety net, should the UI-thread scroll not have reached the ScrollView.
    setTimeout(() => scrollRef.current?.scrollTo({ y: 0, animated: false }), 320);
  };

  transitionToRef.current = (next, reason) => {
    // A tap that is really the end of a drag (a swipe down that began on the header or the tab bar also fired their
    // onPress, which expands the sheet: it went up instead of down) does nothing while the sheet is moving.
    if (reason === 'user' && sheetInMotion()) return;
    // Once the parent has told this sheet to leave, only a NEW selection may bring it back.
    if (closingRef.current && reason !== 'selectionChange') return;
    closingRef.current = false;
    const prev = snapStateRef.current;
    // Leaving full-screen (the down arrow, or a swipe): bring the content back to its top as the sheet slides down,
    // so half-screen shows the sheet's header rather than whatever section was scrolled to.
    if (prev === 'full' && next !== 'full') resetScrollToTop();
    const target = next === 'full' ? FULL_POS : next === 'peek' ? PEEK_Y : COLLAPSED_Y;
    if (__DEV__) console.log('[sheet] Spot', activeSpot.id, prev, '->', next, `reason=${reason}`, 'mapInteracting=', isMapInteracting?.() ?? false);
    snapStateRef.current = next;
    if (next === 'full') revealPanels();
    snapStateSV.value = next;
    setSnapStateReact(next);
    lastPos.value = target;
    if (next === 'full') onExpand?.(); else if (reason !== 'mount') onCollapse?.();
    onSnapStateChange?.(next);
    if (next !== 'full') onCollapsedTopChange?.(H - target);
    sheetPose.set(next === 'full' ? null : target);
    // 'userUI': the gesture worklet already started this exact animation on the UI thread (see snapUI).
    // The slide-in on mount starts two frames late: its ease-out curve does most of its travel in the first frames, which
    // are the ones the UI thread spends building this sheet's views (and starting the camera move), so starting at once
    // let that work swallow the fast part of the slide and it looked like lag. Closing has no such frame, and was smooth.
    if (reason !== 'mount') hidePeekSV.value = 0;   // any later snap (to peek included) shows the strip normally
    // The full-screen content mounts SPOT_PANEL_MOUNT_DELAY_MS after mount (once the camera has zoomed), not as this lands.
    if (reason === 'mount') slideAnim.value = withDelay(MOUNT_SLIDE_DELAY_MS, withTiming(target, MOUNT_SLIDE_CONFIG, finished => { if (finished) hidePeekSV.value = 0; }));
    else if (reason !== 'userUI') slideAnim.value = withTiming(target, SNAP_CONFIG);
  };
  const snapToFullRef = useRef(() => {});
  snapToFullRef.current = () => transitionToRef.current('full', 'user');
  useEffect(() => {
    if (!revealVisit || !isVisited) return;
    setRevealVisit(false);
    switchTabRef.current('visit');
    if (snapStateRef.current !== 'full') snapToFullRef.current();
  }, [revealVisit, isVisited]);
  const snapToCollapsedRef = useRef(() => {});
  snapToCollapsedRef.current = () => transitionToRef.current('collapsed', 'user');
  const snapToPeekRef = useRef(() => {});
  snapToPeekRef.current = () => transitionToRef.current('peek', 'user');
  // JS-callable wrappers for the gesture worklet below (runOnJS needs a plain function
  // reference, not `() => xRef.current()` inlined every call) — matches DestinationSheet.
  const callSnapToFull      = useCallback(() => snapToFullRef.current(), []);
  const callSnapToCollapsed = useCallback(() => snapToCollapsedRef.current(), []);
  const callSnapToPeek      = useCallback(() => snapToPeekRef.current(), []);
  const callSnapBack = useCallback(() => {
    transitionToRef.current(snapStateRef.current, 'snapBack');
  }, []);

  // Slide off the bottom, quickly, when the parent signals it's closing this sheet.
  const lastExitSignalRef = useRef(exitSignal);
  useLayoutEffect(() => {
    if (exitSignal === undefined || exitSignal === lastExitSignalRef.current) return;
    lastExitSignalRef.current = exitSignal;
    closingRef.current = true;
    if (__DEV__) console.log('[sheet] Spot', activeSpot.id, snapStateRef.current, '-> closed', 'reason=exit');
    sheetPose.set(null);
    hidePeekSV.value = 1; slideAnim.value = withTiming(CLOSE_POS, { duration: 180, easing: Easing.in(Easing.cubic) });
  }, [exitSignal]);

  // The UI-thread exit (exitSV, see its prop): marks the sheet closing on the JS side, slides it out, and reports back.
  const markExiting = useCallback(() => {
    closingRef.current = true;
    sheetPose.set(null);
  }, []);
  const exitDone = useCallback(() => { onExitDone?.(); }, [onExitDone]);
  useAnimatedReaction(
    () => exitSV?.value ?? 0,
    (cur, prev) => {
      if (prev === null || cur === prev) return;
      exitingSV.value = true;
      runOnJS(markExiting)();
      hidePeekSV.value = 1; slideAnim.value = withTiming(CLOSE_POS, { duration: 180, easing: Easing.in(Easing.cubic) }, () => { runOnJS(exitDone)(); });
    },
    [exitSV],
  );

  // Imperatively drop to peek from the parent — used when the user pans/zooms the map, from
  // either collapsed or full. No-ops if already peeking or dismissed.
  const lastPeekSignalRef = useRef(peekSignal);
  useLayoutEffect(() => {
    if (peekSignal === undefined || peekSignal === lastPeekSignalRef.current) return;
    lastPeekSignalRef.current = peekSignal;
    if (snapStateRef.current === 'collapsed' || snapStateRef.current === 'full') transitionToRef.current('peek', 'mapGesture');
  }, [peekSignal]);

  // Imperatively collapse from the parent — used by the shared back pill's down-arrow while
  // this sheet is full-screen, AND by re-tapping the already-focused spot's own pin while
  // peeking (that tap doesn't change focusSpotId, so the effect below never fires — this is
  // the only other way for MapScreen to tell this sheet "come back to half-screen"). No-ops
  // on mount (only reacts to actual increments). Reacts from 'peek' too, not just 'full' —
  // re-tapping a peeking spot's pin should bring it back to half-screen exactly like tapping
  // any other spot's pin does.
  const lastCollapseSignalRef = useRef(collapseSignal);
  useLayoutEffect(() => {
    if (collapseSignal === undefined || collapseSignal === lastCollapseSignalRef.current) return;
    lastCollapseSignalRef.current = collapseSignal;
    if (snapStateRef.current === 'full' || snapStateRef.current === 'peek') transitionToRef.current('collapsed', 'backPill');
  }, [collapseSignal]);

  // Slide in from off-screen on first mount.
  useLayoutEffect(() => {
    if (leaving) {
      closingRef.current = true;
      hidePeekSV.value = 1; slideAnim.value = withTiming(CLOSE_POS, { duration: 180, easing: Easing.in(Easing.cubic) }, finished => {
        if (finished) { goneSV.value = 1; handOverPills(); runOnJS(setGone)(true); }
      });
      return;
    }
    // Collapsed, or already peeked if the map is being interacted with.
    const toPeek = !!isMapInteracting?.();
    if (toPeek) hidePeekSV.value = 0;
    transitionToRef.current(toPeek ? 'peek' : 'collapsed', 'mount');
  }, []);

  // A leaving sheet that has slid off is hidden in a commit of its own before the parent unmounts it. The slide runs on the UI
  // thread only (the static flag FORCE_REACT_RENDER_FOR_SETTLED_ANIMATIONS is off, so React never learns where it went), and
  // a commit touching the sheet could redraw it where React last knew it: halfway through its slide-in, near the bottom
  // strip. That is what showed for a moment after the slide off, before the destination sheet came up.
  // `gone` comes a JS render later, and the parent's own commits in that time (the destination sheet mounting) redrew the
  // strip for ~400 ms (recording e16e497c), so the slide's last frame also hides it from the UI thread (goneSV). Display is
  // a layout prop: Reanimated commits it to the shadow tree, unlike the transform, so a later commit keeps it hidden.
  const goneSV = useSharedValue(0);
  const goneStyle = useAnimatedStyle(() => ({ display: goneSV.value ? 'none' : 'flex' }));
  const [gone, setGone] = useState(false);
  useEffect(() => { if (gone) onExited?.(); }, [gone]);

  // Turned into the outgoing sheet while mounted: the same slide off the bottom an outgoing copy does on mount.
  useEffect(() => {
    if (!leaveNow) return;
    closingRef.current = true;
    hidePeekSV.value = 1; slideAnim.value = withTiming(CLOSE_POS, { duration: 180, easing: Easing.in(Easing.cubic) }, finished => {
      if (finished) { goneSV.value = 1; handOverPills(); runOnJS(setGone)(true); }
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leaveNow]);

  // When a NEW spot is tapped on the map (focusSpotId changes), jump the carousel to it and
  // return to the collapsed carousel view.
  //
  // The carousel jump is ALWAYS instant (animated:false), even past the first mount — an
  // animated scrollTo here visibly scrolls PAST every card in between the old and new spot
  // (its content genuinely isn't the target spot mid-flight, not just stale state), which is
  // exactly the "shows the wrong spot, then catches up" complaint this effect exists to fix.
  // activeIndex itself already updates synchronously in the same render as focusSpotId (see
  // its own comment above) — this scrollTo just needs to physically match that same instant,
  // rather than glide the ScrollView's real content offset over on its own schedule.
  //
  // hasHandledFocusRef still gates snapToCollapsedRef (the SHEET's own position, not the
  // carousel) — that transition (e.g. returning from peek/full to collapsed) is a different,
  // deliberately-animated motion nothing here has complained about. Kept on its own ref rather
  // than the "slide in on first mount" effect's — that effect is declared first, so React
  // already flushes it (setting ITS ref) before this effect's own very first run in the same
  // commit, which previously made this effect think it was never the first invocation.
  const hasHandledFocusRef = useRef(false);
  useLayoutEffect(() => {
    const isFirstFocus = !hasHandledFocusRef.current;
    hasHandledFocusRef.current = true;
    carouselOffsetRef.current = (initialIndex + loopOffset) * CARD_SNAP;   // see carouselOffsetRef
    requestAnimationFrame(() => carouselRef.current?.scrollTo({ x: (initialIndex + loopOffset) * CARD_SNAP, animated: false }));
    if (!isFirstFocus) transitionToRef.current(isMapInteracting?.() ? 'peek' : 'collapsed', 'selectionChange');
  }, [focusSpotId]);

  // True once a given gesture has actually been allowed to move the sheet (see the
  // full-screen gate in onUpdate below) — lets onEnd tell "a drag that genuinely engaged"
  // apart from "a touch that ended without ever being allowed to do anything".
  const dragEngagedSV = useSharedValue(false);
  // Migrated off the legacy PanResponder specifically to fix a race with the horizontal
  // carousel ScrollView below: PanResponder and a plain RN ScrollView negotiate ownership of
  // a touch through two independent systems (JS responder chain vs. native scroll
  // recognizer, with the JS side needing a bridge round-trip to decide) — an
  // intended-vertical swipe with a little early sideways jitter could get permanently
  // claimed by the carousel and never come back. `activeOffsetY`/`failOffsetX` make this a
  // native-level, deterministic decision instead, and it only works because the carousel was
  // also switched to GH's ScrollView (see GHScrollView below), putting both gestures in the
  // same recognition system.
  //
  // Runs as a genuine UI-thread worklet now (no `.runOnJS(true)`), matching DestinationSheet's
  // own vertical drag gesture exactly — onUpdate mutates slideAnim directly with zero JS-thread
  // round trip per frame, and runOnJS is used only for the DISCRETE JS-side effects at onEnd
  // (calling the snap-ref wrappers, firing haptics), not for the drag itself. This is NOT the
  // pattern that crashed the app in an earlier migration attempt: that crash came from wrapping
  // an ENTIRE per-frame callback body in `runOnJS(freshInlineClosure)(args)` — a brand-new
  // closure bridged through the JS queue 60+ times/sec. A worklet that writes shared values
  // directly and calls runOnJS(namedCallback)() only a few times per gesture (at onEnd, not
  // every frame) is the standard, safe Reanimated pattern — and it's already proven in this
  // exact app, since DestinationSheet has run on it the whole time.
  // Starts the snap animation inside the gesture worklet, on the UI thread, the same frame the finger lifts; the JS
  // bookkeeping (transitionTo, reason 'userUI') follows through runOnJS but no longer gates the motion. Waiting on the
  // JS thread here was the pause after release: while one of these sheets is open the JS thread is busy with the map.
  const snapUI = (next: 'peek' | 'collapsed' | 'full') => {
    'worklet';
    const target = next === 'full' ? FULL_POS : next === 'peek' ? PEEK_Y : COLLAPSED_Y;
    snapStateSV.value = next;
    lastPos.value = target;
    beginSheetMotion();
    slideAnim.value = withTiming(target, SNAP_CONFIG, finished => { if (finished) endSheetMotion(); });
  };
  // Map gesture started (peekSV): drop to the bottom strip on the UI thread right away; the JS bookkeeping follows.
  const peekFromMapGesture = useCallback(() => {
    if (snapStateRef.current === 'collapsed' || snapStateRef.current === 'full') transitionToRef.current('peek', 'userUI');
  }, []);
  useAnimatedReaction(
    () => peekSV?.value ?? 0,
    (cur, prev) => {
      if (prev === null || cur === prev || exitingSV.value) return;
      if (snapStateSV.value !== 'collapsed' && snapStateSV.value !== 'full') return;
      snapUI('peek');
      runOnJS(peekFromMapGesture)();
    },
    [peekSV],
  );
  const callSnapToFullUI      = useCallback(() => transitionToRef.current('full', 'userUI'), []);
  const callSnapToCollapsedUI = useCallback(() => transitionToRef.current('collapsed', 'userUI'), []);
  const callSnapToPeekUI      = useCallback(() => transitionToRef.current('peek', 'userUI'), []);

  let pan = Gesture.Pan()
    .maxPointers(1)   // a two-finger map pinch that lands on the sheet is never a drag of it
    .activeOffsetY([-10, 10])
    .failOffsetX([-10, 10])
    .onStart(() => {
      dragEngagedSV.value = false;
      revealAskedSV.value = false;
      lastPos.value = slideAnim.value;
    })
    .onUpdate(e => {
      // A map pinch/pan in progress (or just finished) owns this touch: a finger that lands on this
      // sheet during a two-finger map gesture must not drag it (see mapGestureAtSV).
      if (mapGestureAtSV && Date.now() - mapGestureAtSV.value < 400) return;
      // An upward drag is heading for full screen: mount the full-screen content now (revealPanels), while the finger is
      // still moving, instead of when the sheet arrives. A swipe up within ~a second of opening used to land on a blank
      // white sheet while that content was mounted.
      // Defense-in-depth mirror of the old directional check — activeOffsetY/failOffsetX
      // should already guarantee this, but costs nothing to double-check.
      if (Math.abs(e.translationX) >= Math.abs(e.translationY)) return;
      // After the directional check: a sideways carousel swipe drifting upward mounted the full-screen content too.
      if (e.translationY < -10 && !revealAskedSV.value) { revealAskedSV.value = true; runOnJS(revealPanels)(); }
      // Full-screen: only let this gesture pull the sheet down once its inner ScrollView is
      // already scrolled to the top. The translationY threshold used to be 6 — easily crossed
      // by a few pixels of ordinary touch movement while scrolling content that's already at
      // the top (ending a scroll, or an overscroll bounce), which started dragging the sheet
      // itself along with it — and since the back-navigation pill (the down arrow) glides in
      // lockstep with the sheet's own position, that read as the arrow "moving while
      // scrolling" even though nothing was actually being collapsed. 24 requires a clearly
      // deliberate pull before the sheet (and the pill riding along with it) starts moving.
      if (snapStateSV.value === 'full' && !(scrollYSV.value <= 1 && e.translationY > 24)) return;
      dragEngagedSV.value = true;
      beginSheetMotion();   // the sheet is being dragged (sheetMotion.ts); cleared when its settle ends
      const raw = lastPos.value + e.translationY;
      if (snapStateSV.value === 'collapsed' || snapStateSV.value === 'peek') {
        // Peek is the lowest point now — swiping down from either collapsed or peek can no
        // longer dismiss the sheet (exit to the level above). Past PEEK_Y it still visually
        // drags, just heavily damped (rubber-band), so it's clear the gesture registered
        // without actually being able to pull the sheet any further down.
        slideAnim.value = raw > PEEK_Y
          ? Math.max(FULL_POS, PEEK_Y + (raw - PEEK_Y) * 0.35)
          : Math.max(FULL_POS, raw);
      } else {
        slideAnim.value = Math.max(FULL_POS, Math.min(COLLAPSED_Y, raw));
      }
    })
    .onEnd(e => {
      if (mapGestureAtSV && Date.now() - mapGestureAtSV.value < 400) { runOnJS(callSnapBack)(); return; }
      // A gesture that never moved the sheet (a mostly sideways swipe across the carousel that drifted past activeOffsetY:
      // onUpdate ignored it) changes nothing. Its upward flick speed alone sent the sheet to full screen, blank while its
      // content mounted.
      if (!dragEngagedSV.value) return;
      const pos = lastPos.value + e.translationY;
      if (snapStateSV.value === 'peek') {
        // Same as the Explore sheet: a drag carried past the half-screen position commits straight to full-screen
        // (a direct bottom -> top connection); a smaller swipe up stops at half-screen; anything less settles back.
        if (pos <= COLLAPSED_Y) { (snapUI('full'), runOnJS(callSnapToFullUI)()); return; }
        if (e.velocityY < -500 || pos < PEEK_Y - 60) (snapUI('collapsed'), runOnJS(callSnapToCollapsedUI)());
        else (snapUI('peek'), runOnJS(callSnapToPeekUI)());
      } else if (snapStateSV.value === 'collapsed') {
        // Swiping up from collapsed goes to full-screen; swiping down now drops to peek
        // instead of dismissing; anything smaller settles back at collapsed.
        if (e.velocityY < -500 || pos < COLLAPSED_Y - 60) (snapUI('full'), runOnJS(callSnapToFullUI)());
        else if (e.velocityY > 500 || pos > COLLAPSED_Y + 40) (snapUI('peek'), runOnJS(callSnapToPeekUI)());
        else (snapUI('collapsed'), runOnJS(callSnapToCollapsedUI)());
      } else {
        // Carried past the half-screen position: straight down to the bottom view, like the Explore sheet.
        if (pos >= COLLAPSED_Y) (snapUI('peek'), runOnJS(callSnapToPeekUI)());
        else if (e.velocityY > 800 || pos > H * 0.25) (snapUI('collapsed'), runOnJS(callSnapToCollapsedUI)());
        else (snapUI('full'), runOnJS(callSnapToFullUI)());
      }
    });
  // Needed for full-screen swipe-down-to-collapse: without this, the main content
  // ScrollView claims the touch outright once scrolled to top, and this gesture never even
  // starts recognizing. Unlike the carousel below (which needs EXCLUSIVE arbitration via
  // activeOffsetY/failOffsetX, since a horizontal carousel swipe and a vertical collapse are
  // mutually exclusive intents), this one needs SIMULTANEOUS recognition — a downward drag at
  // the top of the ScrollView is legitimately either "no-op scroll" or "start dragging the
  // sheet down", decided by `scrollYSV.value <= 1` inside onUpdate above, not by activeOffset
  // alone. Both this ScrollView and the carousel had to move to GH's ScrollView for their
  // respective fixes to work — GH can only arbitrate against gestures/views it manages.
  pan = pan.simultaneousWithExternalGesture(scrollRef);

  // ── Actions ──────────────────────────────────────────────────────────────────
  // "Mark Visited" marks the spot visited in one tap (a record with nothing logged yet), with an "Add details · Undo" bar;
  // the details are optional and stay one tap away (the bar, the "Add details" pill, the My Visit tab). Same in
  // DestinationSheet and CountrySheet.
  // Makes a spot of this carousel the active card (a tag tapped on a neighbour card, or "Add details" for a spot that is
  // no longer the active one).
  const selectSpot = (spot: Spot) => {
    const idx = spots.findIndex(s => s.id === spot.id);
    if (idx < 0 || idx === activeIndex) return;
    setActiveIndex(idx);
    carouselRef.current?.scrollTo({ x: (idx + loopOffset) * CARD_SNAP, animated: true });
    onActiveSpotChange?.(spots[idx]);
  };
  const markSpotVisited = (spot: Spot) => {
    saveSpotVisited(spot.id, spot.destinationId);
    // Up to full screen on the new My Visit tab (the same reveal a saved trip gets).
    setRevealVisit(true);
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    showVisitToast({
      message: 'Marked visited', actionLabel: 'Add details',
      onAction: () => { selectSpot(spot); setEditingVisitModule('new'); },
      onUndo: () => unvisitSpot(spot.id),
    });
  };
  // Un-marks a visited spot, always after a "Remove visit?" confirmation. From the hero's "Visited" pill or a carousel
  // card's "Visited" tag.
  const unmarkSpotVisited = (spot: Spot) => {
    // Un-visits it entirely: its own trips and rating, and its ticks on destination trips. "Visits" when it has several.
    const rec = useStore.getState().savedSpots[spot.id];
    const trips = rec?.visits?.length ?? (rec?.visitDate ? 1 : 0);
    Alert.alert(
      trips > 1 ? 'Remove visits?' : 'Remove visit?',
      `This will delete all logged visits for ${spot.name}.`,
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Remove', style: 'destructive', onPress: () => unvisitSpot(spot.id) },
      ]
    );
  };
  const handleMarkVisited = () => {
    if (isVisited) unmarkSpotVisited(activeSpot);
    else markSpotVisited(activeSpot);
  };
  // Long press on "Mark Visited", or "Add details" in the bar: the trip editor straight away (the spot becomes visited on save).
  const handleAddVisitDetails = () => {
    setEditingVisitModule('new');
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
  };

  const handleCarouselSettle = (offsetX: number) => {
    carouselReleasedRef.current = false;
    const extIdx = Math.round(offsetX / CARD_SNAP);
    // Landed on a clone (a copy of a spot from the other end) — silently jump to the matching real card's position,
    // which looks identical, completing the wrap-around.
    if (loopOffset && (extIdx < loopOffset || extIdx >= loopOffset + spots.length)) {
      const real = realIndexOfExt(extIdx);
      carouselRef.current?.scrollTo({ x: (real + loopOffset) * CARD_SNAP, animated: false });
      if (real !== activeIndex) { setActiveIndex(real); Haptics.selectionAsync(); onActiveSpotChange?.(spots[real]); }
      return;
    }
    const idx = Math.max(0, Math.min(spots.length - 1, extIdx - loopOffset));
    if (idx === activeIndex) return;
    setActiveIndex(idx);
    Haptics.selectionAsync();
    onActiveSpotChange?.(spots[idx]);
  };

  // The moment the finger lifts, the card the swipe will land on is already known (the scroll view's own snap picks the interval
  // nearest where the release velocity would carry it), so the counter and the map follow the card as it slides instead of waiting
  // for the slide to finish (onMomentumScrollEnd). The settle handler above still corrects a prediction that turns out wrong,
  // and the loop's clone cards are left to it.
  // After the release the slide carries on by itself; the card the scroll position is nearest to is the one it is going to,
  // so each scroll event of that phase also moves the active spot when the nearest card changes. This does not depend on the
  // release-velocity guess below (which can miss), so the counter and the map follow the slide every time.
  // The real spot index a card of the extended list stands for: the loop's leading clone is the last spot and its trailing
  // clone the first, so the counter and the map follow a wrap-around slide as they do any other (they used to wait for the
  // slide to settle there). Settle then does the silent jump to the real card and finds the spot already active.
  function realIndexOfExt(extIdx: number) {
    if (!loopOffset) return Math.max(0, Math.min(spots.length - 1, extIdx));
    const n = spots.length, i = Math.max(0, Math.min(extendedSpots.length - 1, extIdx)) - loopOffset;
    return ((i % n) + n) % n;
  }
  const carouselReleasedRef = useRef(false);
  // Where the carousel is scrolled to, from its scroll events; it opens at the tapped card (contentOffset), which sends
  // none, so it starts there too. Left at 0, the first drag read the carousel as resting on a loop clone and "wrapped"
  // it a whole loop's length along (25 of 57 jumped to 52).
  const carouselOffsetRef = useRef((initialIndex + loopOffset) * CARD_SNAP);
  // A new swipe that starts while the carousel is on (or sliding through) a loop clone first moves it, invisibly, to the
  // same place among the real cards. The settle jump only comes once a slide has fully stopped, so a second swipe made
  // before then used to start from a clone and run past the last one into empty space.
  const handleCarouselDragStart = () => {
    carouselReleasedRef.current = false;
    if (!loopOffset) return;
    const x = carouselOffsetRef.current, n = spots.length, ext = Math.round(x / CARD_SNAP);
    if (ext >= loopOffset && ext < loopOffset + n) return;
    const shifted = x + (ext < loopOffset ? n : -n) * CARD_SNAP;
    carouselOffsetRef.current = shifted;
    carouselRef.current?.scrollTo({ x: shifted, animated: false });
  };
  const handleCarouselScroll = (offsetX: number) => {
    carouselOffsetRef.current = offsetX;
    if (!carouselReleasedRef.current) return;
    const idx = realIndexOfExt(Math.round(offsetX / CARD_SNAP));
    if (idx === activeIndex) return;
    setActiveIndex(idx);
    Haptics.selectionAsync();
    onActiveSpotChange?.(spots[idx]);
  };
  const handleCarouselRelease = (offsetX: number, velocityX: number) => {
    carouselReleasedRef.current = true;
    // iOS "fast" deceleration (0.99/ms) carries a release at v pt/ms about 99·v pt further.
    const projected = offsetX + velocityX * 99;
    const idx = realIndexOfExt(Math.round(projected / CARD_SNAP));
    if (idx === activeIndex) return;
    setActiveIndex(idx);
    Haptics.selectionAsync();
    onActiveSpotChange?.(spots[idx]);
  };

  // "Explore nearby" (SpotAbout, below) taps a sibling spot in this same destination — same
  // "jump the carousel to a given real index" mechanics as a direct tap on a carousel card
  // (see the CarouselCard onPress below), just keyed by id instead of by extendedSpots index.
  const handleSelectNearby = useCallback((spot: Spot) => {
    const idx = spots.findIndex(s => s.id === spot.id);
    if (idx === -1 || idx === activeIndex) return;
    setActiveIndex(idx);
    carouselRef.current?.scrollTo({ x: (idx + loopOffset) * CARD_SNAP, animated: true });
    onActiveSpotChange?.(spots[idx]);
    // Jump the sheet's own content back to its top — otherwise the newly selected spot's
    // hero/name renders wherever the PREVIOUS spot's scroll position happened to be (often
    // mid-page, since "Nearby" sits near the bottom), which reads as if nothing changed.
    scrollRef.current?.scrollTo({ y: 0, animated: true });
  }, [spots, activeIndex, loopOffset, onActiveSpotChange]);

  const heroTopRowTop = insets.top + 6;

  // Spotify-style header (see the fixed HERO PHOTO layer): the photo dims as content covers it, the header text fades as
  // it nears the compact title bar, the bar fades in once the name has gone under it, and the tab bar pins below it.
  const COMPACT_BAR_H = heroTopRowTop + 36;
  const heroTextTopSV = useSharedValue(HERO_H - insets.bottom - 200);
  const heroDimStyle = useAnimatedStyle(() => ({
    opacity: interpolate(scrollYSV.value, [0, (HERO_H - insets.bottom) * 0.85], [0, 0.55], Extrapolation.CLAMP),
  }));
  const heroTextFadeStyle = useAnimatedStyle(() => {
    const t = heroTextTopSV.value - COMPACT_BAR_H;
    // Holds until the text has reached the bar, then fades as it rises past it.
    return { opacity: interpolate(scrollYSV.value, [t + 10, t + 80], [1, 0], Extrapolation.CLAMP) };
  });
  // The bar and the pinned tab bar are one piece: the bar appears exactly where the tab bar pins under it.
  // The bar is fixed at the top (COMPACT TITLE BAR) and fades in around the moment the tab bar arrives under it and
  // pins — the sticky header (stickyHeaderIndices) leaves exactly the bar's height above the tab bar for it.
  const compactBarStyle = useAnimatedStyle(() => {
        const at = (HERO_H - insets.bottom) - 24 - COMPACT_BAR_H;
    return { opacity: interpolate(scrollYSV.value, [at - 40, at + 10], [0, 1], Extrapolation.CLAMP) };
  });
  // The fade now starts up to 40px before the tab bar reaches the bar, so for that stretch the bar's white grows down to meet the
  // tab bar's top edge: no strip of the hero photo shows between them while it fades in.
  const compactBarGrowStyle = useAnimatedStyle(() => {
    const at = (HERO_H - insets.bottom) - 24 - COMPACT_BAR_H;
    return { height: COMPACT_BAR_H + Math.min(40, Math.max(0, at - scrollYSV.value)) };
  });


  // The tab bar: only a visited spot has more than one tab (My Visit + About), so only it gets the bar; an unvisited spot
  // gets just the empty cap (see below) and goes straight to its About content.
  // Rendered inline in the scroll content, and again `pinned` under the compact bar once that one scrolls up to it.
  const renderTabBar = (pinned: boolean) => (
isVisited ? (
            <View style={[st.tabBar, pinned && st.tabBarPinned]}>
              <Pressable
                style={st.tabBtn}
                onPress={() => {
                  // Tapping a subtab from half/bottom-screen expands to full, same as the
                  // other sheets' own tab bars — the tab bar itself is only fully readable at
                  // full-screen, so tapping it signals "show me this content".
                  if (sheetInMotion()) return;   // the end of a drag, not a tap (see transitionTo)
                  if (snapStateRef.current !== 'full') snapToFullRef.current();
                  switchTabRef.current('visit');
                }}
              >
                <TabLabel index={0} slide={tabSlideAnim}>My Visit</TabLabel>
              </Pressable>
              <View style={st.tabDivider} />
              <Pressable
                style={st.tabBtn}
                onPress={() => {
                  if (sheetInMotion()) return;   // the end of a drag, not a tap (see transitionTo)
                  if (snapStateRef.current !== 'full') snapToFullRef.current();
                  switchTabRef.current('about');
                }}
              >
                <TabLabel index={1} slide={tabSlideAnim}>About</TabLabel>
              </Pressable>
              <Reanimated.View style={[st.tabIndicatorTrack, tabIndicatorLeft]}>
                <View style={st.tabIndicator} />
              </Reanimated.View>
            </View>
          ) : (
            // One tab is no tab bar: an unvisited spot has only About, so no "About" label or underline is drawn. What
            // stays is the bar's shape — the white, round-topped edge that tucks over the hero's bottom and is what the
            // ScrollView pins (stickyHeaderIndices) — as a slim cap with nothing in it.
            // Once the sheet is scrolled and the bar is pinned under the title bar, the same hairline a destination's pinned
            // bar has closes it off. The cap is one element inline and pinned, so the line fades in with the title bar
            // (compactBarStyle) rather than being there while the cap still tucks over the hero.
            <View style={[st.tabBar, st.tabBarCap, pinned && st.tabBarPinned]}>
              <Reanimated.View pointerEvents="none" style={[st.tabCapBorder, compactBarStyle]} />
            </View>
          )
  );

  return (
    <Reanimated.View style={[st.backdrop, goneStyle, gone && st.gone]} pointerEvents="box-none">
      <Reanimated.View pointerEvents="none"
        style={[StyleSheet.absoluteFill, { backgroundColor: 'rgba(0,0,0,0.45)' }, backdropStyle]} />
      <View
        pointerEvents={snapStateReact === 'full' ? 'box-none' : 'none'}
        style={StyleSheet.absoluteFill}>
        <Pressable style={StyleSheet.absoluteFill} onPress={() => snapToCollapsedRef.current()} />
      </View>

      <Reanimated.View pointerEvents="none" style={[st.sheetShadow, sheetAnimStyle]} />

      <GestureDetector gesture={pan}>
      <Reanimated.View style={[st.sheet, sheetAnimStyle]}>
        <Reanimated.View style={[StyleSheet.absoluteFill, { overflow: 'hidden' }, contentOpacityStyle]}>
        {/* An outgoing copy (leaving) only ever rests at half-screen or peek, where this whole
            full-screen layer is fully transparent (contentOpacityStyle) — so it skips it, keeping
            the copy cheap to mount in the busy commit that swaps sheets (MapScreen "Sheet swaps"). */}
        {/* Until the full-screen content is mounted, the hero's dark backdrop stands in for it, so a quick swipe up shows
            the photo area loading rather than a blank white sheet. */}
        {!leaving && !panelsReady && <View pointerEvents="none" style={[st.heroBackdrop, { height: HERO_H - insets.bottom }]} />}
        {!leaving && panelsReady && (
        <GestureDetector gesture={tabSwipeGesture}>
        <View style={{ flex: 1 }}>
        {/* ── HERO PHOTO — a fixed layer BEHIND the scroll content (Spotify-style): scrolling slides the header text
            and then the content over it while the photo stays put, dimming as it is covered. */}
        <View pointerEvents="none" style={[st.heroBackdrop, { height: HERO_H - insets.bottom }]}>
              <EntityPhoto
                cacheKey={activePhotoKey} cache={photoCache} load={loadActivePhoto} lowRes={activeCardPhoto}
                subject={photoSubject(spotPhotoTitle(activeSpot))}
                fallback={<PatternPlaceholder seed={activeSpot.id} idPrefix="spotHeroPat" />}
              />
              <View pointerEvents="none" style={[st.heroTopFade, { height: insets.top + 80 }]}>
                <Svg style={StyleSheet.absoluteFill}>
                  <Defs>
                    <SvgLinearGradient id="spotHeroTopGrad" x1="0" y1="0" x2="0" y2="1">
                      {TOP_FADE_STOPS.map(({ offset, opacity }) => (
                        <Stop key={offset} offset={offset} stopColor="#000" stopOpacity={opacity} />
                      ))}
                    </SvgLinearGradient>
                  </Defs>
                  <Rect x="0" y="0" width="100%" height="100%" fill="url(#spotHeroTopGrad)" />
                </Svg>
              </View>
              <View pointerEvents="none" style={st.gradWrap}>
                <Svg style={StyleSheet.absoluteFill}>
                  <Defs>
                    <SvgLinearGradient id="spotHeroScrimGrad" x1="0" y1="0" x2="0" y2="1">
                      {GRADIENT_STOPS.map(({ offset, opacity }) => (
                        <Stop key={offset} offset={offset} stopColor="#000" stopOpacity={opacity} />
                      ))}
                    </SvgLinearGradient>
                  </Defs>
                  <Rect x="0" y="0" width="100%" height="100%" fill="url(#spotHeroScrimGrad)" />
                </Svg>
              </View>
          <Reanimated.View style={[StyleSheet.absoluteFill, { backgroundColor: '#000' }, heroDimStyle]} />
        </View>
        <GHScrollView
          ref={(r: any) => { (scrollRef as any).current = r; scrollAnimRef(r); }}
          style={{ flex: 1 }}
          scrollEnabled bounces={false}
          stickyHeaderIndices={[1]}
          showsVerticalScrollIndicator={false}
          onScroll={e => { scrollYSV.value = e.nativeEvent.contentOffset.y; }}
          scrollEventThrottle={16}
          // White to the bottom of the sheet, like the content above it — the trailing padding, and any
          // space left under a short tab (e.g. My Visit with one small trip card), otherwise showed the
          // sheet's light gray as a stray strip.
          // Transparent where the hero sits (the fixed photo shows through); white from the tab bar down.
          contentContainerStyle={{ flexGrow: 1 }}
          keyboardShouldPersistTaps="handled"
        >
          {/* ── HERO (active spot, shown when expanded) ─────────────────── */}
          <View style={[st.hero, { height: HERO_H - insets.bottom }]}>
            {/* Top row — the back/collapse button that used to live here is gone; the
                shared back-navigation pill (rendered by the map screen, not this sheet) now
                glides to sit in that same top-left spot instead, identical to
                DestinationSheet. Only the visited-status pill stays, on the right. */}
            <View style={[st.heroTopRow, { top: heroTopRowTop, justifyContent: 'flex-end' }]}>
              <View style={st.heroActionsRight}>
                <Pressable
                  style={[st.heroVisitPill, isVisited && st.heroIconBtnVisited]}
                  onPress={handleMarkVisited} onLongPress={isVisited ? undefined : handleAddVisitDetails} hitSlop={10}>
                  {isVisited
                    ? <Check size={15} color="white" strokeWidth={2.75} />
                    : <Plus size={15} color="white" strokeWidth={2.75} />}
                  <Text style={st.heroVisitPillTxt}>{isVisited ? 'Visited' : 'Mark Visited'}</Text>
                </Pressable>
              </View>
            </View>

            <Reanimated.View
              style={[st.heroBottomStack, heroTextFadeStyle]}
              onLayout={e => { heroTextTopSV.value = e.nativeEvent.layout.y; }}
            >
              <View style={st.heroContent}>
                <Text style={[st.heroName, heroNameSize(activeSpot.name)]}>{activeSpot.name}</Text>
                <HeroPlaceMeta spot={activeSpot} destination={destination} />
              </View>
            </Reanimated.View>
          </View>

          {/* ── STICKY HEADER — the compact title bar and the tab bar (see renderTabBar) as one piece, pinned natively by
              the ScrollView (stickyHeaderIndices) the frame its top reaches the sheet's top. Pulled up by its bar's
              height so the tab bar still tucks over the hero's bottom edge; the bar part stays transparent (and
              untouchable) until it fades in just before pinning. */}
          <View pointerEvents="box-none" style={{ marginTop: -(COMPACT_BAR_H + 24), zIndex: 2 }}>
            {/* Room the title bar (fixed at the top — see COMPACT TITLE BAR) pins over; transparent here. */}
            <View pointerEvents="none" style={{ height: COMPACT_BAR_H }} />
            {/* White behind the tab bar's rounded top corners once pinned under the bar. */}
            <Reanimated.View pointerEvents="none" style={[st.tabCornerFill, { top: COMPACT_BAR_H }, compactBarStyle]} />
            {renderTabBar(true)}
          </View>

          {/* Tucked 2px under the bar (marginTop/paddingTop): while the sheet moves, the natively-pinned bar and this white block can land a sub-pixel
              apart and flash a thin seam; the overlap leaves nothing to show through. */}
          <View style={{ flexGrow: 1, backgroundColor: 'white', marginTop: -2, paddingTop: 2, paddingBottom: insets.bottom + 36 }}>

          {/* ── CONTENT ────────────────────────────────────────────────── */}
          <View style={st.content}>
            {isVisited ? (
              <Reanimated.View style={[st.slideTrack, slideTrackStyle]}>
                <Reanimated.View style={[st.slideRow, slideRowStyle]}>
                  {/* ── MY VISIT PANEL ─────────────────────────────────── */}
                  <Reanimated.View style={[st.slidePanel, panelShiftVisit]} onLayout={e => measurePanel(0, e.nativeEvent.layout.height)}>
                    {/* Each logged visit is its own standalone module — its own title, dates,
                        photos, and notes — like a separate journal entry. Shared with
                        DestinationSheet/CountrySheet — see VisitCardList. No selector section
                        here (a spot has nothing beneath it to tag a visit with). */}
                    {/* The spot's one rating, above its visits: it is the spot's, not any one visit's (the visit cards
                        used to each show and edit it, so rating one visit changed them all). */}
                    {/* Only alongside a visit: with none logged (the last one removed), there is nothing to rate yet. */}
                    {localVisits.length > 0 && <MyRating spotId={activeSpot.id} value={savedSpot?.rating ?? 0} />}
                    <VisitCardList
                      defaultTitle={`${activeSpot.name} Visit`}
                      noun="Visit"
                      visits={localVisits}
                      onEditVisit={setEditingVisitModule}
                      onNewVisit={() => setEditingVisitModule('new')}
                      onOpenGallery={setGalleryVisit}
                      hideSingleDayCount
                    />
                  </Reanimated.View>

                  {/* ── ABOUT PANEL ────────────────────────────────────── */}
                  <Reanimated.View style={[st.slidePanel, panelShiftAbout]} onLayout={e => measurePanel(1, e.nativeEvent.layout.height)}>
                    <SpotAbout spot={activeSpot} tabbed nearbySpots={nearbySpots} onSelectNearby={handleSelectNearby} onExplore={() => snapToCollapsedRef.current()} nearbyHlScrollRef={nearbyHlScrollRef} />
                  </Reanimated.View>
                </Reanimated.View>
              </Reanimated.View>
            ) : (
              <SpotAbout spot={activeSpot} nearbySpots={nearbySpots} onSelectNearby={handleSelectNearby} onExplore={() => snapToCollapsedRef.current()} nearbyHlScrollRef={nearbyHlScrollRef} />
            )}
          </View>
          </View>
        </GHScrollView>
        {/* ── COMPACT TITLE BAR — fixed at the very top; fades in as the tab bar arrives under it and pins (the sticky
            header leaves exactly this much room above the tab bar), and out again as it scrolls back down. */}
        <Reanimated.View pointerEvents="none" style={[st.compactBar, st.compactBarFixed, { height: COMPACT_BAR_H, paddingTop: heroTopRowTop }, compactBarStyle, compactBarGrowStyle]}>
          <Text style={st.compactBarTitle} numberOfLines={1}>{activeSpot.name}</Text>
        </Reanimated.View>


        </View>
        </GestureDetector>
        )}{/* end tabSwipeGesture wrapper */}
        </Reanimated.View>{/* end full-content wrapper */}

        {/* ── CAROUSEL — collapsed overlay: all spots in this destination. Fixed height
            (COMPACT_H) rather than one measured from its own content — always exactly
            half the screen, top edge at the midpoint, bottom edge flush above the tab
            bar. ── */}
        <Reanimated.View
          // Faded out but still in place at full-screen (see FULL_FADE_END_Y) — mustn't swallow
          // taps meant for the full content beneath it there.
          pointerEvents={snapStateReact === 'full' ? 'none' : 'auto'}
          style={[st.carouselWrap, { height: COMPACT_H }, carouselOpacityStyle]}
        >
          <View pointerEvents="none" style={st.pillRow}>
            <View style={st.pill} />
          </View>

          {/* Heading — indicates you're browsing the spots within this destination */}
          <View style={st.carHeader}>
            <View style={{ flex: 1 }}>
              {onTitlePress ? (
                // The destination's name doubles as the back button: "‹ Canberra" opens Canberra's sheet.
                <Pressable
                  style={({ pressed }) => [st.carDestBtn, pressed && { opacity: 0.5 }]}
                  onPress={onTitlePress}
                  hitSlop={{ top: 6, bottom: 6, left: 8, right: 8 }}
                  accessibilityRole="button"
                  accessibilityLabel={`Back to ${destination?.name ?? ''}`}
                >
                  <ChevronLeft size={20} color="#111827" strokeWidth={2.5} style={st.carDestChevron} />
                  <Text style={[st.carDest, { flexShrink: 1 }]} numberOfLines={2} ellipsizeMode="tail">{destination?.name}</Text>
                </Pressable>
              ) : (
                <Text style={st.carDest} numberOfLines={2} ellipsizeMode="tail">{nearLabel ?? (destination ? destination.name : spotCountry(activeSpot))}</Text>
              )}
            </View>
            {spots.length > 1 && <Text style={st.carCounter}>{activeIndex + 1} / {spots.length}</Text>}
            {!!onGoToList && (
              <Pressable
                style={st.carListBtn}
                onPress={() => { Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light); onGoToList(); }}
                hitSlop={8}
              >
                <LayoutGrid size={14} color="#6B7280" />
                <Text style={st.carListBtnTxt}>Grid view</Text>
              </Pressable>
            )}
          </View>

          {/* flex:1 (new) — rather than sizing itself off content and leaving the exact
              remainder as unclaimed blank space, this now claims ALL the vertical room the
              carousel column has left after the header/hint rows, so the card (via its own
              flex:1 chain below) fills it automatically instead of needing a hand-tuned
              magic-number height that only happens to fit on some devices. */}
          <GHScrollView
            ref={carouselRef}
            // At the tapped spot's card from the first frame: the scrollTo that puts it there (see the focusSpotId effect)
            // waits for a frame callback on the JS thread, busy as the sheet opens, and until then a far-off placeholder
            // card showed, blank, for up to a second.
            contentOffset={{ x: (initialIndex + loopOffset) * CARD_SNAP, y: 0 }}
            horizontal
            directionalLockEnabled
            showsHorizontalScrollIndicator={false}
            snapToInterval={CARD_SNAP}
            decelerationRate="fast"
            style={{ flex: 1 }}
            contentContainerStyle={{ paddingHorizontal: SIDE_PAD, paddingTop: 8, paddingBottom: 4 }}
            scrollEventThrottle={16}
            onScrollBeginDrag={handleCarouselDragStart}
            onScroll={e => handleCarouselScroll(e.nativeEvent.contentOffset.x)}
            onMomentumScrollBegin={() => { carouselReleasedRef.current = true; }}
            onScrollEndDrag={e => handleCarouselRelease(e.nativeEvent.contentOffset.x, e.nativeEvent.velocity?.x ?? 0)}
            onMomentumScrollEnd={e => handleCarouselSettle(e.nativeEvent.contentOffset.x)}
          >
            {extendedSpots.map((item, i) => (
              // Only the cards near the active one are real; the rest are same-sized blank cards. A big destination
              // (Wellington: 30 spots, 32 cards with the loop clones) used to mount every card at once — each with its
              // own photo fetch and gradient — on the tap that opens the sheet, which is what held the sheet back.
              // Nearness is counted round the loop, so a clone of a card next to the active one is real too and the clone
              // hand-off never lands on a blank card; clones of far-off spots stay blank.
              loopDistance(item.realIndex, activeIndex) > carouselWindow ? (
                <View key={`${item.spot.id}-${i}`} style={[st.card, st.cardShadowUnvisited, st.cardPlaceholder, { width: CARD_W, marginRight: CARD_GAP, height: '100%' }]} />
              ) : (
              <CarouselCard
                key={`${item.spot.id}-${i}`}
                spot={item.spot}
                isActive={item.realIndex === activeIndex}
                gradId={`${i}`}
                onPress={() => {
                  if (item.realIndex !== activeIndex) {
                    setActiveIndex(item.realIndex);
                    carouselRef.current?.scrollTo({ x: (item.realIndex + loopOffset) * CARD_SNAP, animated: true });
                    onActiveSpotChange?.(spots[item.realIndex]);
                  }
                  snapToFullRef.current();
                }}
                onAddVisit={() => { selectSpot(item.spot); markSpotVisited(item.spot); }}
                onRemoveVisit={() => { selectSpot(item.spot); unmarkSpotVisited(item.spot); }}
                onAddVisitDetails={() => {
                  // The editor opens straight over the carousel; the sheet stays put underneath. It
                  // only goes full-screen once a trip is saved (revealVisit), to show it on My Visit —
                  // expanding first made the sheet visibly rise before the editor appeared.
                  selectSpot(item.spot);
                  handleAddVisitDetails();
                }}
              />
              )
            ))}
          </GHScrollView>

          {/* Sandwiched between the card's bottom edge and the tab bar below — a carousel-
              level hint (not tied to any one card) since the card itself was shrunk to make
              room for it here. */}
          <View pointerEvents="none" style={st.carouselHintRow}>
            <ChevronUp size={13} color="#9CA3AF" strokeWidth={2.5} />
            <Text style={st.carouselHintTxt}>Swipe up to explore</Text>
          </View>
        </Reanimated.View>

        {/* ── PEEK STRIP — a thin sliver of the active spot's hero image with its name,
            shown only once the sheet has been dropped down past collapsed (via peekSignal,
            fired when the user pans/zooms the map). Tapping it returns to collapsed. ── */}
        <Reanimated.View
          pointerEvents="box-none"
          style={[st.peekStrip, peekOpacityStyle]}
        >
          <Pressable style={StyleSheet.absoluteFill} onPress={() => { if (isPressBlocked?.()) return; snapToCollapsedRef.current(); }}>
            <EntityPhoto instant placeholderColor="#111827" cacheKey={activePhotoKey} cache={photoCache} load={loadActivePhoto} lowRes={activeCardPhoto} subject={photoSubject(spotPhotoTitle(activeSpot))} fallback={<PatternPlaceholder seed={activeSpot.id} idPrefix="spotPeekPat" />} />
            <View pointerEvents="none" style={st.peekScrim} />
            <View pointerEvents="none" style={st.peekPillRow}>
              <View style={st.peekPill} />
            </View>
            <View pointerEvents="none" style={st.peekNameRow}>
              <Text style={st.peekNameTxt} numberOfLines={1}>{activeSpot.name}</Text>
              {/* The flag and country, then a divider and the destination (none for a standalone spot). */}
              <View style={st.peekMetaRow}>
                {!!spotCountryCode(activeSpot) && (
                  <View style={st.peekFlagCircle}>
                    <View style={st.peekFlagClip}>
                      <FlagImage code={spotCountryCode(activeSpot)!} style={st.peekFlagImg} />
                    </View>
                  </View>
                )}
                <Text style={[st.peekMetaTxt, st.peekMetaShrink]} numberOfLines={1}>{spotCountry(activeSpot)}</Text>
                {!!destination && (
                  <>
                    <View style={st.peekMetaDivider} />
                    <Text style={[st.peekMetaTxt, st.peekMetaShrink]} numberOfLines={1}>{destination.name}</Text>
                  </>
                )}
              </View>
            </View>
          </Pressable>
        </Reanimated.View>
      </Reanimated.View>
      </GestureDetector>

      {editingVisitModule !== null && (
        <VisitModuleSheet
          existingCount={localVisits.length}
          entityName={activeSpot.name}
          visit={editingVisitModule === 'new' ? null : editingVisitModule}
          onSave={handleSaveVisitModule}
          onDelete={handleDeleteVisitModule}
          onClose={() => setEditingVisitModule(null)}
          // No selectorLabel/selectorItems — a spot has nothing beneath it to tag a visit with.
          onRemoveLegacy={() => unsaveSpot(activeSpot.id)}
          // The spot's one rating (not the visit's): edited in the My Visit tab's "My rating" row. The editor asks for it
          // only while the spot has none, so logging a first visit can rate it in passing.
          ratingValue={savedSpot?.rating ?? 0}
          onRatingChange={r => updateSpot(activeSpot.id, { rating: r || undefined })}
          // Spots call these "visits", not "trips" — a spot is a single stop, not a whole
          // journey. Also hides the "1 day" subtitle for a same-day visit (still shows a real
          // multi-day count, e.g. camping).
          noun="Visit"
          hideSingleDayCount
        />
      )}
      {galleryVisit && (
        <PhotoGalleryModal
          photos={galleryVisit.photos ?? []}
          title={galleryVisit.title || `${activeSpot.name} Visit`}
          onClose={() => setGalleryVisit(null)}
        />
      )}
    </Reanimated.View>
  );
}

// ── Photo gallery (a sliding row of extra photos on the About tab) ─────────────
// Which spots have one, and how many photos each shows, is decided by scripts/build-spot-galleries.ts (0–10, by how many
// good photos exist and how popular the spot is) into src/data/spotGalleries.json. A spot with no entry shows no gallery.
const GALLERY_PHOTO_W = Math.min(W * 0.62, 260);
const GALLERY_PHOTO_H = Math.round(GALLERY_PHOTO_W * 0.68);
const GALLERY_GAP = 8;

// The photo gallery on the About tab is switched off for now; set true to bring it back (data in spotGalleries.json is kept).
const SHOW_SPOT_GALLERY = false;
function SpotGallery({ spotId }: { spotId: string }) {
  const photos = ((spotGalleries as unknown as Record<string, ManifestEntry[]>)[spotId] ?? []);
  if (photos.length === 0) return null;
  return (
    <View style={st.section}>
      {/* Bleeds to the screen edges (the content column pads 16), snaps to each photo, and uses the gesture-handler scroll
          view like the carousel so it doesn't fight the sheet's own vertical drag. */}
      <GHScrollView
        horizontal showsHorizontalScrollIndicator={false}
        snapToInterval={GALLERY_PHOTO_W + GALLERY_GAP} decelerationRate="fast"
        style={st.galleryScroll} contentContainerStyle={st.galleryRow}
      >
        {photos.map((p, i) => (
          <View key={p.o} style={st.galleryPhoto}>
            <Image source={{ uri: buildThumbUrl(p, 960) }} style={StyleSheet.absoluteFill} resizeMode="cover" />
            {i === 0 && (
              <View style={st.galleryCount}>
                <ImageIcon size={13} color="white" />
                <Text style={st.galleryCountTxt}>{photos.length} {photos.length === 1 ? 'photo' : 'photos'}</Text>
              </View>
            )}
          </View>
        ))}
      </GHScrollView>
    </View>
  );
}

// Icon colours for the two at-a-glance facts on the About tab: icon colour on a light tint of the same hue, traffic-lit
// by visitTimeTone / spotCostTone (spots.ts).
const GLANCE_TONE = {
  green:  { bg: '#DCFCE7', fg: '#16A34A' },
  yellow: { bg: '#FEF9C3', fg: '#CA8A04' },
  orange: { bg: '#FFEDD5', fg: '#EA580C' },
};

// ── About panel (shared between visited/non-visited) ──────────────────────────
function SpotAbout({ spot, tabbed, nearbySpots, onSelectNearby, onExplore, nearbyHlScrollRef }: { spot: Spot; tabbed?: boolean; nearbySpots: Spot[]; onSelectNearby: (spot: Spot) => void; onExplore?: () => void; nearbyHlScrollRef?: React.RefObject<GHScrollView | null> }) {
  // The favicon URL that failed to load (not a bare flag): this panel is reused as the spot changes, so a flag set by one spot's
  // missing favicon used to stick and show the globe for every spot opened after it.
  const [failedFavicon, setFailedFavicon] = useState<string | null>(null);
  const ticketFaviconUri = useMemo(() => {
    if (!spot.ticketUrl) return null;
    try {
      const host = new URL(spot.ticketUrl).hostname;
      return `https://www.google.com/s2/favicons?domain=${host}&sz=64`;
    } catch {
      return null;
    }
  }, [spot.ticketUrl]);

  return (
    <>
      {/* Unvisited: tuck up under the slim cap. Visited (`tabbed`): sit below the full tab bar, which would otherwise clip the icons. */}
      <View style={[st.section, { marginTop: tabbed ? 4 : -10 }]}>
        {/* Two at-a-glance facts, each icon on its own tinted circle: time needed and cost (traffic-light coloured). */}
        <View style={st.glanceCard}>
          <View style={st.glanceItem}>
            <View style={[st.glanceIconCircle, { backgroundColor: GLANCE_TONE[visitTimeTone(spot.visitHoursMin)].bg }]}>
              <Clock size={20} color={GLANCE_TONE[visitTimeTone(spot.visitHoursMin)].fg} />
            </View>
            <Text style={st.glanceVal} numberOfLines={1}>{formatVisitTime(spot.visitHoursMin, spot.visitHoursMax)}</Text>
            <Text style={st.glanceLbl}>Time Needed</Text>
          </View>
          <View style={st.glanceDivider} />
          <View style={st.glanceItem}>
            <View style={[st.glanceIconCircle, { backgroundColor: GLANCE_TONE[spotCostTone(spot)].bg }]}>
              <Ticket size={20} color={GLANCE_TONE[spotCostTone(spot)].fg} />
            </View>
            <CostValue spot={spot} />
            <Text style={st.glanceLbl} numberOfLines={1}>{spotCostLabel(spot)}</Text>
          </View>
        </View>
      </View>

      {SHOW_SPOT_GALLERY && <SpotGallery spotId={spot.id} />}

      {/* The description moved here from the hero: below the time / cost / rating row, above the official site. */}
      <View style={st.section}>
        <Text style={st.aboutBio}>{spot.bio}</Text>
      </View>

      {/* Official site: one card that opens the site (left out for a spot with no official site). */}
      {!!spot.ticketUrl && (
        <View style={st.section}>
          <View style={st.linksCard}>
            <Pressable style={st.linksRow} onPress={() => Linking.openURL(spot.ticketUrl!)}>
              {ticketFaviconUri && failedFavicon !== ticketFaviconUri
                ? <Image source={{ uri: ticketFaviconUri }} style={st.siteFavicon} onError={() => setFailedFavicon(ticketFaviconUri)} />
                : <View style={st.siteFavicon}><Globe size={18} color="#2563EB" /></View>}
              <View style={st.siteText}>
                <Text style={st.siteEyebrow}>OFFICIAL SITE</Text>
                <Text style={st.siteName} numberOfLines={1}>{spot.name}</Text>
              </View>
              <View style={st.siteBtn}>
                <ExternalLink size={18} color="#374151" />
              </View>
            </Pressable>
          </View>
        </View>
      )}

      {/* Nearby — same design as the destination sheet's "Popular Spots" row (square SpotCards,
          same width, same horizontal scroll): the destination's other spots, one tap away.
          "Explore" collapses this sheet to half-screen, back to the full carousel of spots. */}
      {nearbySpots.length > 0 && (
        <View style={[st.section, st.nearbySection]}>
          <View style={st.secHeadRow}>
            <Text style={st.sectionTitle}>NEARBY SPOTS</Text>
            {!!onExplore && (
              <Pressable style={st.seeAllRow} onPress={onExplore} hitSlop={8}>
                <Text style={st.seeAllTxt}>See all</Text>
                <ChevronRight size={15} color="#16A34A" />
              </Pressable>
            )}
          </View>
          <GHScrollView ref={nearbyHlScrollRef} horizontal showsHorizontalScrollIndicator={false} style={st.hlScroll} contentContainerStyle={st.hlRow}>
            {nearbySpots.map(s => (
              <SpotCard key={s.id} spot={s} width={NEARBY_CARD_W} onPress={() => onSelectNearby(s)} />
            ))}
          </GHScrollView>
        </View>
      )}
      {/* A touch higher than the shared default (closer to the Nearby Spots row) and with more room below. */}
      <AIContentNote style={{ marginTop: -8, marginBottom: 24 }} />
    </>
  );
}

// A tab's label, its colour following the panels' slide (the selected one dark): it changes with the tap or swipe, not when
// the tab state catches up once the slide has ended (the other sheets' TabLabel).
function TabLabel({ index, slide, children }: { index: number; slide: SharedValue<number>; children: React.ReactNode }) {
  const style = useAnimatedStyle(() => ({
    color: interpolateColor(slide.value, [-(index + 1) * W, -index * W, -(index - 1) * W], ['#9CA3AF', '#111827', '#9CA3AF']),
  }));
  return <Reanimated.Text style={[st.tabBtnTxt, style]} numberOfLines={1}>{children}</Reanimated.Text>;
}

// A spot's "My rating" row (My Visit). The stars follow a tap at once, from their own state: written straight to the
// store, a tap re-rendered the whole spot sheet (and everything else reading saved spots) before the stars could change,
// which read as slow. The store gets the rating a moment later, once taps have stopped.
const RATING_SAVE_MS = 400;
const MyRating = React.memo(function MyRating({ spotId, value }: { spotId: string; value: number }) {
  const updateSpot = useStore(s => s.updateSpot);
  const [shown, setShown] = useState(value);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRef = useRef<{ spotId: string; rating: number } | null>(null);
  const flush = useCallback(() => {
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
    const p = pendingRef.current;
    pendingRef.current = null;
    if (p) updateSpot(p.spotId, { rating: p.rating || undefined });   // 0: cleared (StarRating), stored as no rating
  }, [updateSpot]);
  // Another spot, or a rating changed elsewhere (the visit editor): show it, saving any rating still pending first.
  useEffect(() => { if (!pendingRef.current) setShown(value); }, [value]);
  useEffect(() => { flush(); setShown(value); }, [spotId]);   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => flush, [flush]);
  const onChange = useCallback((r: number) => {
    setShown(r);
    pendingRef.current = { spotId, rating: r };
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(flush, RATING_SAVE_MS);
  }, [spotId, flush]);
  return (
    <View style={st.myRating}>
      <Text style={st.myRatingLabel}>My Rating</Text>
      <StarRating value={shown} size={22} onChange={onChange} />
      {shown > 0 && <Text style={st.myRatingNum}>{shown}</Text>}
    </View>
  );
});

const st = StyleSheet.create({
  backdrop: { ...StyleSheet.absoluteFill, zIndex: 210, elevation: 210 } as any,
  // `top: 0` (fixed) + a `translateY` transform driving position, instead of animating
  // `top` directly — `top` is a layout property, so animating it forces a full layout pass
  // on the JS thread every frame; `transform` is GPU-composited and (critically) natively
  // drivable, which is what let the settle-spring animations below switch to
  // `useNativeDriver: true` — the actual fix for this sheet's drag/settle jank.
  gone: { display: 'none' },
  sheet: {
    position: 'absolute', left: 0, right: 0, top: 0, height: H, overflow: 'hidden',
    borderTopLeftRadius: 24, borderTopRightRadius: 24, backgroundColor: '#F9FAFB',
  },
  sheetShadow: {
    position: 'absolute', left: 0, right: 0, top: 0, height: H,
    borderTopLeftRadius: 24, borderTopRightRadius: 24, backgroundColor: '#F9FAFB',
    shadowColor: '#000', shadowOpacity: 0.22, shadowRadius: 20,
    shadowOffset: { width: 0, height: -6 }, elevation: 16,
  },

  // ── Carousel overlay ──────────────────────────────────────────────────────
  carouselWrap: {
    position: 'absolute', left: 0, right: 0, top: 0, overflow: 'hidden',
    backgroundColor: 'white', borderTopLeftRadius: 24, borderTopRightRadius: 24,
  },
  pillRow: { alignItems: 'center', paddingTop: 8, paddingBottom: 3 },
  pill:    { width: 36, height: 4, borderRadius: 2, backgroundColor: 'rgba(0,0,0,0.18)' },
  carHeader: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 20, paddingTop: 3, paddingBottom: 9 },
  carDest:    { fontSize: 19, fontFamily: 'PlayfairDisplay_700Bold', color: '#111827' },
  carDestBtn: { flexDirection: 'row', alignItems: 'center', alignSelf: 'flex-start', marginLeft: -8 },
  // The chevron sits 2 pt further left than the title (-10 vs -8); the extra right margin keeps the title where it was.
  carDestChevron: { marginLeft: -2, marginRight: 3 },
  carCounter: { fontSize: 13, fontWeight: '700', color: '#9CA3AF', marginLeft: 12 },
  carListBtn:    { flexDirection: 'row', alignItems: 'center', gap: 4,
                   marginLeft: 12, paddingHorizontal: 8, paddingVertical: 5,
                   borderRadius: 8, borderWidth: 1, borderColor: '#E5E7EB' },
  carListBtnTxt: { fontSize: 12.5, fontWeight: '600', color: '#6B7280' },

  // Carousel card — portrait layout: a full-width image forming the top half, a plain white
  // content column (name, time/cost, blurb) forming the bottom half. The border lives on
  // this outer element; a separate inner wrapper (cardInner) owns overflow:'hidden' so the
  // image's top corners get clipped to the card's rounded shape. No shadow (flat cards).
  card: {
    backgroundColor: 'white', borderRadius: 18,
    borderWidth: 1.5, borderColor: '#DADEE3',
  },
  // Baseline (non-active) border tint by visited status — same green as cardVisitedTag.
  cardShadowVisited:   { borderColor: '#059669' },
  cardShadowUnvisited: { borderColor: '#9CA3AF' },
  cardActive:          { borderColor: '#16A34A' },
  cardActiveUnvisited: { borderColor: '#9CA3AF' },
  // Radius is the outer card's (18) minus its borderWidth (1.5) — matching it exactly to 18
  // left a hairline of the card's white background showing at each corner, since the inner
  // rect (inset by the border) needs a slightly smaller radius to sit flush inside it.
  cardInner: { borderRadius: 16.5, overflow: 'hidden' },
  // Stand-in for a card outside CAROUSEL_WINDOW: the card's frame with the photo area's dark fill.
  cardPlaceholder: { backgroundColor: '#111827', overflow: 'hidden' },
  cardImageWrap: { width: '100%', flex: 1, backgroundColor: '#111827' },
  // Smooth gradient (matches the full-screen hero's own scrim) behind the bottom-left text
  // overlay, tall enough to cover the name block so it stays legible over any
  // photo — a flat rect banded visibly at its edge, which this replaced.
  cardImageGradWrap: { position: 'absolute', left: 0, right: 0, bottom: 0, height: 80 },
  // Green "Visited" tag, top-right of the image — only rendered when actually visited.
  cardVisitedTag: {
    position: 'absolute', top: 10, right: 10,
    flexDirection: 'row', alignItems: 'center', gap: 4,
    backgroundColor: '#059669', borderRadius: 10,
    paddingHorizontal: 9, paddingVertical: 5,
  },
  cardVisitedTagTxt: { fontSize: 12, fontWeight: '700', color: 'white' },
  // Same top-right slot as cardVisitedTag — shown instead of it for unvisited spots.
  cardAddVisitTag: {
    position: 'absolute', top: 10, right: 10,
    flexDirection: 'row', alignItems: 'center', gap: 4,
    backgroundColor: 'rgba(0,0,0,0.45)', borderRadius: 10,
    paddingHorizontal: 9, paddingVertical: 5,
  },
  cardAddVisitTagTxt: { fontSize: 12, fontWeight: '700', color: 'white' },
  // Bottom-left overlay on the image itself, sitting on the gradient (cardImageGradWrap).
  cardImageInfo: { position: 'absolute', left: 14, right: 14, bottom: CARD_INFO_BOTTOM },
  cardName:    { fontSize: 25, fontFamily: 'PlayfairDisplay_700Bold', color: 'white', lineHeight: 28,
                 letterSpacing: -0.3,
                 textShadowColor: 'rgba(0,0,0,0.3)', textShadowRadius: 4, textShadowOffset: { width: 0, height: 1 } },
  // Time-to-spend and cost, side by side below the image rather than overlaid on it.
  cardStatRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 5 },
  cardTimeRow: { flexDirection: 'row', alignItems: 'center', gap: 4, flexShrink: 0 },
  cardTimeTxt: { fontSize: 12.5, fontWeight: '700', color: 'white', textShadowColor: 'rgba(0,0,0,0.5)', textShadowRadius: 3, textShadowOffset: { width: 0, height: 1 } },
  cardStatDivider: { width: 1, height: 12, marginHorizontal: 2, backgroundColor: 'rgba(255,255,255,0.7)' },
  cardBio:     { fontSize: 12.5, fontWeight: '500', color: 'rgba(255,255,255,0.92)', lineHeight: 16, textShadowColor: 'rgba(0,0,0,0.5)', textShadowRadius: 3, textShadowOffset: { width: 0, height: 1 } },
  // Sits below the carousel (a sibling of the ScrollView, not any one card) — sandwiched
  // between the active card's bottom edge and the tab bar underneath. marginTop:'auto'
  // pins it to the bottom of the now fixed-height carouselWrap even when the card content
  // above doesn't fill the whole half-screen.
  carouselHintRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 4,
    marginTop: 'auto',
    paddingTop: 3, paddingBottom: COLLAPSED_GAP,
  },
  carouselHintTxt: { fontSize: 12, fontWeight: '600', color: '#9CA3AF' },

  // Peek strip — thin hero-image sliver with the active spot's name, shown while peeking.
  peekStrip: {
    position: 'absolute', left: 0, right: 0, top: 0, height: PEEK_STRIP_H, overflow: 'hidden',
    borderTopLeftRadius: 24, borderTopRightRadius: 24,
  },
  peekScrim: { position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.35)' },
  peekPillRow: { alignItems: 'center', paddingTop: 8 },
  peekPill: { width: 36, height: 4, borderRadius: 2, backgroundColor: 'rgba(229,231,235,0.85)' },
  peekNameRow: { position: 'absolute', left: 16, right: 16, bottom: 8, gap: 2 },
  // The meta row under the name, matching DestinationSheet's peek strip: 13 pt medium, the header's divider, a white-ringed flag.
  peekMetaRow: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  peekMetaTxt: { fontSize: 13, color: 'rgba(255,255,255,0.92)', fontWeight: '500' },
  peekMetaShrink: { flexShrink: 1 },
  peekMetaDivider: { width: 1, height: 11, backgroundColor: 'rgba(255,255,255,0.40)', marginHorizontal: 3 },
  peekFlagCircle: { width: 18, height: 18, borderRadius: 9, backgroundColor: '#fff', alignItems: 'center', justifyContent: 'center' },
  peekFlagClip: { width: 15, height: 15, borderRadius: 7.5, overflow: 'hidden' },
  peekFlagImg: { width: 15, height: 15 },
  // Matches DestinationSheet's own peekNameTxt exactly — same serif face as the full-screen
  // hero name, just smaller to fit this thin bottom-screen strip.
  peekNameTxt: { fontSize: 30, fontFamily: 'PlayfairDisplay_700Bold', color: 'white', letterSpacing: -0.4 },

  // Hero
  hero: { width: '100%', height: HERO_H, overflow: 'hidden', justifyContent: 'flex-end' },
  // Behind the status bar and the top buttons only (a flat layer over the whole photo used to darken all of it).
  heroTopFade: { position: 'absolute', top: 0, left: 0, right: 0 },
  gradWrap: { position: 'absolute', left: 0, right: 0, bottom: 0, height: GRAD_H_TOTAL },
  heroTopRow: { position: 'absolute', left: 14, right: 14,
                flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', zIndex: 10 },
  backPill: { flexDirection: 'row', alignItems: 'center', gap: 4, maxWidth: W * 0.6,
              backgroundColor: 'rgba(255,255,255,0.97)', borderRadius: 22,
              paddingHorizontal: 12, paddingVertical: 9,
              shadowColor: '#000', shadowOpacity: 0.14, shadowRadius: 10,
              shadowOffset: { width: 0, height: 3 }, elevation: 6 },
  backPillArrow: { fontSize: 13, color: '#374151', fontWeight: '700' },
  backPillTxt: { fontSize: 13, fontWeight: '600', color: '#111827' },
  heroIconBtn: { width: 36, height: 36, borderRadius: 18, backgroundColor: 'rgba(0,0,0,0.35)',
                 alignItems: 'center', justifyContent: 'center',
                 borderWidth: 1.5, borderColor: 'rgba(255,255,255,0.25)' },
  heroActionsRight:   { flexDirection: 'row', gap: 10, alignItems: 'center' },
  heroIconBtnVisited: { backgroundColor: '#059669', borderColor: 'rgba(16,185,129,0.5)' },
  heroVisitPill: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    height: 36, borderRadius: 18, paddingHorizontal: 14,
    backgroundColor: 'rgba(0,0,0,0.35)',
    borderWidth: 1.5, borderColor: 'rgba(255,255,255,0.25)',
  },
  heroVisitPillTxt: { fontSize: 13, fontWeight: '700', color: 'white' },
  heroBottomStack: {},
  heroContent: { paddingHorizontal: 20, paddingBottom: 48, paddingTop: 8, gap: 10 },
  heroName: { fontSize: 34, fontFamily: 'PlayfairDisplay_700Bold', color: 'white', letterSpacing: -0.5 },
  heroMeta: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  heroMetaTxt: { fontSize: 14, color: 'rgba(255,255,255,0.90)', fontWeight: '500' },
  heroMetaDivider: { width: 1, height: 12, backgroundColor: 'rgba(255,255,255,0.40)', marginHorizontal: 8 },
  // HeroPlaceMeta's invisible one-line copy: wide enough that nothing in it wraps or shrinks.
  heroMetaMeasure: { position: 'absolute', left: 0, top: 0, width: 4000, opacity: 0 },
  // The spot description, in the About panel between the glance row and the official site.
  aboutBio: { padding: 16, borderRadius: 18, borderWidth: 1, borderColor: '#E5E7EB', backgroundColor: 'white', fontSize: 15, lineHeight: 22, fontWeight: '400', color: '#374151' },

  // Tab bar
  heroBackdrop: { position: 'absolute', top: 0, left: 0, right: 0, overflow: 'hidden', backgroundColor: '#111827' },
  compactBar: {
    backgroundColor: 'white', alignItems: 'center', paddingHorizontal: 60,
  },
  tabCornerFill: { position: 'absolute', left: 0, right: 0, height: 24, backgroundColor: 'white' },
  compactBarFixed: { position: 'absolute', top: 0, left: 0, right: 0, zIndex: 3 },
  compactBarTitle: { height: 36, lineHeight: 36, fontSize: 16, fontWeight: '700', color: '#111827' },
  tabBarOverlay: {
    position: 'absolute', left: 0, right: 0, zIndex: 2,
    shadowColor: '#000', shadowOpacity: 0.08, shadowRadius: 6, shadowOffset: { width: 0, height: 2 }, elevation: 4,
  },
  tabBarPinned: { marginTop: 0 },
  tabBar: { flexDirection: 'row', backgroundColor: 'white',
            borderTopLeftRadius: 24, borderTopRightRadius: 24, marginTop: -24,
            borderBottomWidth: 1, borderBottomColor: '#D1D5DB', zIndex: 1, overflow: 'hidden' },
  // No tab bar for a single tab: the same white round-topped edge, but only tall enough to be a cap, with no hairline.
  tabBarCap: { height: 24, borderBottomWidth: 0 },
  // The destination tab bar's hairline (borderBottomWidth 1, #D1D5DB), for the cap that has no tab bar: faded in with the title bar.
  tabCapBorder: { position: 'absolute', left: 0, right: 0, bottom: 0, height: 1, backgroundColor: '#D1D5DB' },
  tabBtn: { flex: 1, paddingVertical: 15, alignItems: 'center' },
  tabDivider: { width: StyleSheet.hairlineWidth, marginVertical: 14, backgroundColor: '#E5E7EB' },
  tabBtnTxt: { fontSize: 15, fontWeight: '600', color: '#9CA3AF' },
  // Sliding underline — outer track keeps the existing per-tab left/width positioning; the
  // visible bar itself is a narrower, centered child so it doesn't span the full tab width.
  tabIndicatorTrack: { position: 'absolute', bottom: 0, width: '50%', alignItems: 'center' },
  tabIndicator: { width: 28, height: 2.5, backgroundColor: '#111827', borderRadius: 2 },

  // Content
  content: { backgroundColor: 'white', padding: 16, gap: 16 },
  // The panel's own gap (16) and the visit list's top padding (20) already sit between this row and the first visit card,
  // so the row takes some of that back.
  myRating: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 10, marginTop: 6, marginBottom: -8 },
  myRatingLabel: { fontSize: 15, fontWeight: '700', color: '#111827' },
  myRatingNum: { marginLeft: -4, fontSize: 15, fontWeight: '700', color: '#6B7280', fontVariant: ['tabular-nums'] },
  slideTrack: { overflow: 'hidden', marginHorizontal: -16, width: W },
  slideRow: { flexDirection: 'row', alignItems: 'flex-start', width: W * 2 },
  slidePanel: { width: W, paddingHorizontal: 16, gap: 16 },

  // My Visit cards
  dateRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 10 },
  dateVal: { flex: 1, fontSize: 15, fontWeight: '600', color: '#111827' },
  datePh:  { flex: 1, fontSize: 15, color: '#9CA3AF' },
  reviewTxt: { fontSize: 15, color: '#374151', lineHeight: 24 },
  reviewPh:  { fontSize: 15, color: '#C4C9D4', lineHeight: 24 },

  // About
  section: { gap: 10 },
  sectionTitle: { fontSize: 13, fontWeight: '800', color: '#9CA3AF', letterSpacing: 0.4 },
  // One combined card (was two separate ones) — a vertical divider between the two halves
  // instead of a gap, white background, light gray border. Same border strength as
  // DestinationSheet's About-tab boxes (its ABOUT_BORDER, '#D8DBE0') — was a fainter '#F0F1F3'.
  // White box, gray border (the About boxes' '#D8DBE0'), black clock and ticket icons on a light gray
  // circle.
  // No box around the three facts — just the row, with a hairline divider between them.
  // Three equal columns, each fact centred in its own, with a hairline divider between them.
  glanceCard: { flexDirection: 'row' },
  // No top padding: the icons sit right at the content's own 16 px inset below the tab bar / cap.
  glanceItem: { flex: 1, alignItems: 'center', paddingTop: 0, paddingBottom: 18, paddingHorizontal: 6, gap: 4 },
  glanceDivider: { width: 1, backgroundColor: '#E5E7EB', marginTop: 0, marginBottom: 14 },
  // Colour comes inline per fact (GLANCE_TONE).
  glanceIconCircle: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center', marginBottom: 4 },
  glanceVal: { fontSize: 16, fontWeight: '700', color: '#111827', lineHeight: 22 },
  glanceLbl: { fontSize: 12, color: '#9CA3AF', fontWeight: '500' },
  costValWrap: { alignSelf: 'stretch', alignItems: 'center' },
  // Invisible copy of the one-line price in a wide box (600 pt), only to measure its natural width via onTextLayout.
  costMeasure: { position: 'absolute', opacity: 0, left: 0, top: 0, width: 600 },
  // Official site — one white card; the row is a favicon-sized tile, a gray eyebrow and the name.
  linksCard: { backgroundColor: 'white', borderRadius: 18, borderWidth: 1, borderColor: '#E5E7EB', overflow: 'hidden' },
  linksRow: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12 },
  siteFavicon: { width: 32, height: 32, borderRadius: 8, backgroundColor: '#F3F4F6', alignItems: 'center', justifyContent: 'center' },
  siteText: { flex: 1, gap: 2 },
  siteEyebrow: { fontSize: 11, fontWeight: '600', color: '#9CA3AF', letterSpacing: 0.6 },
  siteName: { fontSize: 16, fontWeight: '700', color: '#111827' },
  siteBtn: { width: 40, height: 40, borderRadius: 20, backgroundColor: '#E5E7EB', alignItems: 'center', justifyContent: 'center' },

  // Photo gallery — a bleed-to-the-edge sliding row of rounded photos, the first carrying a "N photos" pill.
  galleryScroll: { marginHorizontal: -16 },
  galleryRow: { gap: GALLERY_GAP, paddingHorizontal: 16 },
  galleryPhoto: { width: GALLERY_PHOTO_W, height: GALLERY_PHOTO_H, borderRadius: 16, overflow: 'hidden', backgroundColor: '#E5E7EB' },
  galleryCount: { position: 'absolute', left: 10, bottom: 10, flexDirection: 'row', alignItems: 'center', gap: 5,
                  backgroundColor: 'rgba(0,0,0,0.55)', borderRadius: 10, paddingHorizontal: 9, paddingVertical: 5 },
  galleryCountTxt: { fontSize: 12, fontWeight: '700', color: 'white' },

  // "Explore nearby" — same header + horizontal-scroll pattern as the destination sheet's own
  // "Popular Spots" row (see DestinationSheet's plainSectionHeader/seeAllRow/hlScroll/hlRow).
  secHeadRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  seeAllRow:  { flexDirection: 'row', alignItems: 'center', gap: 1 },
  seeAllTxt:  { fontSize: 14, fontWeight: '600', color: '#16A34A' },
  // The padding gives the cards' shadows room inside the horizontal ScrollView, which clips to its own
  // bounds — the negative margins take that room back out of the layout. Below the cards it has to cover
  // the full shadow (radius 8 + 2 offset, ~18px of falloff); at 12 the shadow ended in a hard edge.
  hlScroll:   { marginHorizontal: -12, marginTop: -12, marginBottom: -18 },
  hlRow:      { gap: 14, paddingHorizontal: 12, paddingTop: 12, paddingBottom: 22 },
  // Extra breathing room below the carousel — it's the last section in the About panel, and
  // hlScroll's own negative marginBottom (pulled up to tighten the row-to-card gap) otherwise
  // leaves almost nothing between the cards and the panel's own scroll-end padding.
  // marginTop adds to (not replaces) the 16px gap the panel's own `content`/`slidePanel`
  // container already puts between sibling sections, since this section wants more room
  // above it than the others get.
  nearbySection: { paddingBottom: 16, marginTop: 8 },
});

// Memoized: the map screen re-renders continuously while the camera moves, and a re-render of the sheet is a React
// commit on its animated views for no reason. With stable props it now renders only when its own inputs change.
// A sheet leaving in place (leaveNow) takes no new props at all: a render of it after its slide off, from the parent
// mounting the sheet that replaces it, redrew it where React last knew it was (the slide runs on the UI thread only, see
// `gone`), and the carousel showed again as a strip at the bottom while the destination sheet came up.
export default React.memo(SpotSheet, (prev, next) => {
  if (prev.leaveNow && next.leaveNow) return true;
  const keys = Object.keys(next) as (keyof Props)[];
  return keys.length === Object.keys(prev).length && keys.every(k => Object.is(prev[k], next[k]));
});
