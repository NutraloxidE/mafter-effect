/** 音声が鳴っている動画の速度補正の上限（聞こえない範囲）。 */
const MAX_AUDIBLE_CORRECTION = 0.04;
/** ミュート中の動画は速く追いついてよい。 */
const MAX_MUTED_CORRECTION = 0.5;

/** §11.4 — 映像の遅れ（秒・正 = 映像が遅い）を縮める playbackRate。 */
export function computePlaybackRateForSync(errorSec: number, fps: number, muted = false): number {
  const f = Math.max(1, fps);
  if (!Number.isFinite(errorSec) || Math.abs(errorSec) <= 0.25 / f) return 1;
  const max = muted ? MAX_MUTED_CORRECTION : MAX_AUDIBLE_CORRECTION;
  return 1 + Math.max(-max, Math.min(max, errorSec * 2));
}
