// TEMP probe: why destination pins settle late after a country tap. Posts to the Mac's log sink (port 8099), for 5 s after
// a country tap. Remove before merging.
import { NativeModules } from 'react-native';
const host = (() => {
  try { return new URL(NativeModules.SourceCode?.getConstants?.().scriptURL ?? NativeModules.SourceCode?.scriptURL).hostname; } catch { return '192.168.4.30'; }
})();
const SINK = `http://${host}:8099`;
let t0 = 0;
let buf: string[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;
export const probeStart = (what: string) => { t0 = Date.now(); pp(`=== ${what}`); };
export const probing = () => t0 > 0 && Date.now() - t0 < 5000;
export function pp(msg: string) {
  if (!probing()) return;
  buf.push(`[pins] ${String(Date.now() - t0).padStart(5)} ${msg}`);
  if (!timer) timer = setTimeout(() => {
    timer = null;
    const body = buf.join('\n'); buf = [];
    fetch(SINK, { method: 'POST', body }).catch(() => {});
  }, 300);
}
