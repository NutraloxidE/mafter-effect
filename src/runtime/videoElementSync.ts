import { computePlaybackRateForSync } from "./playbackRate";

/** preview 再生と scrub/export で video 要素の時刻同期方針を切り替える。 */

export const EXPORT_VIDEO_TARGET_ATTR = "data-mafter-export-video-target";

const DEFAULT_VIDEO_FRAME_WAIT_MS = 1500;
/** HTMLMediaElement.HAVE_CURRENT_DATA — 定数直書き（node テスト環境に HTMLMediaElement が無い） */
const HAVE_CURRENT_DATA = 2;

/** rVFC が new presented frame の提示時刻 mediaTime を渡す（stale フレーム判別に使う）。 */
type RvfMeta = { mediaTime?: number };
type VideoWithRvf = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: (now: number, meta: RvfMeta) => void) => number;
};

/** target フレームを実際に present し終えるまでの最大待ち（rVFC 未発火時のフォールバック）。 */
const PRESENT_WAIT_MS = 300;

/**
 * export の seek ごとに、目的フレームの提示を記録する。提示は `seeked` より先に来ることが多く、
 * seeked 後に rVFC を登録すると取り逃して PRESENT_WAIT_MS いっぱい待ってしまう。
 */
interface ExportSeek { seekTo: number; frameSec: number; presented: boolean; handle?: number }
const exportSeeks = new WeakMap<HTMLVideoElement, ExportSeek>();

function trackExportSeek(video: HTMLVideoElement, seekTo: number, fps: number): void {
  const rvf = (video as VideoWithRvf).requestVideoFrameCallback;
  if (typeof rvf !== "function") return;
  const previous = exportSeeks.get(video);
  if (previous?.handle !== undefined) video.cancelVideoFrameCallback?.(previous.handle);
  const frameSec = 1 / Math.max(1, fps);
  const seek: ExportSeek = { seekTo, frameSec, presented: false };
  exportSeeks.set(video, seek);
  // seek 先は comp フレームの中央。そこから 1 フレーム以内に始まる提示だけを目的フレームとみなす。
  // 直前フレームの遅れた提示は必ず範囲外になる（素材が低 fps で範囲外なら従来の待ちに任せる）。
  const onFrame = (_now: number, meta: RvfMeta): void => {
    if (exportSeeks.get(video) !== seek) return;
    seek.handle = undefined;
    const mt = meta?.mediaTime;
    if (typeof mt === "number" && mt <= seekTo && mt > seekTo - frameSec) {
      seek.presented = true;
      return;
    }
    seek.handle = rvf.call(video, onFrame);
  };
  seek.handle = rvf.call(video, onFrame);
}

/** いま止まっている位置への export seek で、目的フレームが提示済みか。 */
function isExportSeekPresented(video: HTMLVideoElement, targetSec: number | undefined): boolean {
  const seek = exportSeeks.get(video);
  return targetSec !== undefined
    && seek?.presented === true
    && !video.seeking
    && Math.abs(video.currentTime - seek.seekTo) < 1e-3
    && targetSec <= seek.seekTo
    && seek.seekTo - targetSec <= seek.frameSec + 1e-6;
}

/** Competing event/timeout branches share one cleanup, including the losing listeners. */
function waitMediaEvent(target: EventTarget, types: string[], ms: number): Promise<void> {
  return new Promise(resolve => {
    const done = () => {
      clearTimeout(timer);
      for (const type of types) target.removeEventListener(type, done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, ms));
    for (const type of types) target.addEventListener(type, done, { once: true });
  });
}

/**
 * rVFC で「target に一致する presented フレーム」が出るまで待つ。
 * seek 完了直後の最初の rVFC が seek 前に提示済みの古いフレームを指すことがあるため、
 * mediaTime ≈ target を満たす present を待って初めて resolve する（every-Nth stale capture 防止）。
 * targetSec 未指定 = 1 present 待ち。rVFC 非対応/未発火環境は maxMs でフォールバック。
 */
function waitPresentedFrame(
  video: HTMLVideoElement,
  targetSec: number | undefined,
  fps: number,
  maxMs: number,
): Promise<void> {
  if (maxMs <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const rvf = (video as VideoWithRvf).requestVideoFrameCallback;
    if (typeof rvf !== "function") { resolve(); return; }
    let finished = false;
    let handle: number | undefined;
    const done = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (handle !== undefined) video.cancelVideoFrameCallback?.(handle);
      resolve();
    };
    const timer = setTimeout(done, maxMs);
    const tol = videoSeekThresholdSec(fps);
    const tick = (_now: number, meta: RvfMeta): void => {
      if (finished) return;
      handle = undefined;
      const mt = meta?.mediaTime;
      if (targetSec === undefined || typeof mt !== "number" ||
          (mt <= targetSec + tol && mt > targetSec - 1 / Math.max(1, fps) - tol)) {
        done();
        return;
      }
      handle = rvf.call(video, tick);
    };
    handle = rvf.call(video, tick);
  });
}

/**
 * seek / decode の完了を待つ（currentTime が target に乗り data が揃うまで）。
 * present（rVFC）待ちはしない。export の present 待ちと preview warm-up が共有する step 1。
 * 戻り値: deadline 内に readyState >= HAVE_CURRENT_DATA && videoWidth > 0 に達したか。
 */
async function waitVideoDataReady(video: HTMLVideoElement, deadline: number): Promise<boolean> {
  while (performance.now() < deadline) {
    if (video.seeking) {
      await waitMediaEvent(video, ["seeked"], Math.min(50, deadline - performance.now()));
      continue;
    }
    if (video.currentTime >= video.duration) {
      // 終端ちょうどは readyState が HAVE_METADATA に落ち、drawImage も空になる。最終フレームへ戻す。
      video.currentTime = Math.max(0, video.duration - videoSeekThresholdSec(30));
      continue;
    }
    if (video.readyState < HAVE_CURRENT_DATA || video.videoWidth <= 0) {
      await waitMediaEvent(video, ["loadeddata", "loadedmetadata"], Math.min(40, deadline - performance.now()));
      continue;
    }
    return true;
  }
  return video.readyState >= HAVE_CURRENT_DATA && video.videoWidth > 0;
}

/**
 * export 前に video の seek / decode / present が完了するのを待つ。
 * targetSec 指定時は target フレームが実際に提示されるまで待つ（古いフレーム capture 防止）。
 */
export async function waitForVideoFrame(
  video: HTMLVideoElement,
  targetSec?: number,
  timeoutMs = DEFAULT_VIDEO_FRAME_WAIT_MS,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  const fps = 30;

  const tracked = exportSeeks.get(video);
  // 1. seek / decode の完了を待つ（currentTime が target に乗り data が揃うまで）。
  await waitVideoDataReady(video, deadline);

  if (isExportSeekPresented(video, targetSec)) return;

  // 2. target フレームが compositor に present されるまで待つ（drawImage が新フレームを得る）。
  const presentBudget = Math.min(PRESENT_WAIT_MS, Math.max(0, deadline - performance.now()));
  await waitPresentedFrame(video, targetSec, fps, presentBudget);
  // A timed-out seek must not leave a recursive rVFC loop alive. Do not cancel a newer seek.
  const seek = exportSeeks.get(video);
  if (seek === tracked && seek?.handle !== undefined) {
    video.cancelVideoFrameCallback?.(seek.handle);
    seek.handle = undefined;
    exportSeeks.delete(video);
  }
}

const DEFAULT_PRIME_TIMEOUT_MS = 800;

/**
 * preview warm-up（§11.4）: target 時刻へ scrub 同型 seek し、loadeddata（decode 済みフレーム）
 * まで待つ。rVFC present 待ちはしない＝再生開始を遅らせない。export の決定論 seek（exportStep +
 * waitForVideoFrame）は一切経由しない（INV-2 非干渉）。
 * 成功 = deadline 内に readyState >= HAVE_CURRENT_DATA && videoWidth > 0。失敗は best-effort。
 */
export async function primeVideoElement(
  video: HTMLVideoElement,
  targetSec: number,
  fps: number,
  timeoutMs = DEFAULT_PRIME_TIMEOUT_MS,
): Promise<boolean> {
  if (!Number.isFinite(targetSec) || targetSec < 0) return false;
  const deadline = performance.now() + Math.max(0, timeoutMs);
  // 既に data 揃いなら syncVideoElementTime は半フレーム以内で再 seek せず即返る。
  syncVideoElementTime(video, targetSec, fps, { playbackMode: false });
  return waitVideoDataReady(video, deadline);
}

/**
 * scrub 中の seek 詰まり対策。inflight seek 中に新しい currentTime 代入を重ねると
 * デコーダの seek（キーフレーム検索→前方デコード）が積み上がってもっさりする。
 * 要素ごとに最新の希望時刻だけ保持し、seeked 完了後に最新値へ1回だけ追従する。
 * scrub 経路専用（export=決定論 seek+待ち / playback=native play はこの state を触らない）。
 */
const scrubSeekState = new WeakMap<HTMLVideoElement, { pending: number | null; listening: boolean }>();

export interface VideoElementSyncOptions {
  /** true = タイムライン再生中（ネイティブ decode に任せる） */
  playbackMode: boolean;
  /** mp4/png export: 各フレームを正確な target 時刻へ決定論 seek（INV-2） */
  exportStep?: boolean;
  /**
   * true = このフレームでカット境界を跨いだ（entry の子要素を作り直した／プールから
   * 別クリップ用に再取得した）。再生中の resync 判定を緩い PLAYBACK_RESYNC_THRESHOLD_SEC
   * ではなく半フレーム精度で行い、trim-in が前クリップの停止位置とわずかにズレる
   * ケースで seek が抜けるのを防ぐ（真に連続するカットは半フレーム以内なら無音継続を維持）。
   */
  forceSeek?: boolean;
  /** 実際に画面へ出た最新フレームの時刻（rVFC mediaTime）。無ければ currentTime で測る。 */
  presentedSec?: number;
  /**
   * true = seek 中もタイムラインが進む（音声マスター等）。追いつき seek の先を、
   * その動画の seek 所要時間ぶん未来にして、終わった時点で同期するようにする。
   */
  compensateSeek?: boolean;
  /**
   * §11.7 bundle: true の間は playbackMode 中でも unmute しない（muted のまま再生を進める）。
   * ページロード直後（ユーザー操作前）の unmute 付き play() はブラウザの autoplay ポリシーで
   * 拒否され currentTime が進まなくなる（=映像だけフリーズ）。ジェスチャー前は muted のまま
   * ネイティブ再生を進め、初回ジェスチャーのコールスタック内で unmute する側で解除する。
   * editor preview は Play 自体がユーザー操作なので常に false のまま無関係。
   */
  forceMuted?: boolean;
}

/**
 * ソース尺を超えた target を最終フレームの開始時刻に丸める（尺不明なら素通し）。
 * 終端を超えて play()/seek すると、先頭からの再生し直しや毎フレームの seek になる。
 */
export function clampToMediaEnd(targetSec: number, durationSec: number, fps: number): number {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return targetSec;
  return Math.min(targetSec, Math.max(0, durationSec - 1 / Math.max(1, fps)));
}

function setVideoPlaybackRate(video: HTMLVideoElement, next: number): void {
  if (Math.abs(video.playbackRate - next) <= 0.001) return;
  try {
    video.playbackRate = next;
  } catch {
    /* playbackRate best-effort */
  }
}

/** 半フレーム未満の差は無視（scrub/export の過剰 seek 抑制）。 */
export function videoSeekThresholdSec(fps: number): number {
  return 0.5 / Math.max(1, fps);
}

/**
 * カット境界（要素プール再取得）でのソース読み出し位置の連続性判定。
 * 「ct と target の差」で seek 要否を決めると、通常の再生 decode lag（数フレーム）が
 * 半フレーム閾値を常に超え、真に連続するシームレス境界でも毎回 seek が発火して
 * プール再利用が保っている映像・内蔵音声の連続（§11.4）を壊す。
 * そこで target の軌道どうしを比較する: 前フレームの target（前クリップの最終描画時刻）
 * から経過フレームぶん進めた時刻と新クリップの target が半フレーム以内なら
 * 「真に連続するカット」= seek 不要。trim-in がずれている場合だけ seek させる。
 * prev が無い（新規要素・warm-up 投入のみ）や逆行は連続と見なさない（安全側 = seek 判定へ）。
 */
export function isSourceContinuousAcrossCut(
  prevTargetSec: number | undefined,
  prevTargetFrame: number | undefined,
  targetSec: number,
  frame: number,
  fps: number,
): boolean {
  if (
    prevTargetSec === undefined ||
    prevTargetFrame === undefined ||
    !Number.isFinite(prevTargetSec) ||
    !Number.isFinite(prevTargetFrame)
  ) {
    return false;
  }
  const framesAdvanced = frame - prevTargetFrame;
  if (framesAdvanced < 0) return false;
  const expected = prevTargetSec + framesAdvanced / Math.max(1, fps);
  return Math.abs(targetSec - expected) <= videoSeekThresholdSec(fps);
}

/**
 * 再生中はネイティブ play() に任せ、本当の不連続（ループ復帰・大ジャンプ）でのみ再同期する閾値。
 * 小さな decode lag drift で毎フレーム seek すると、旧 HW（例: Ivy Bridge / HD 4000）では
 * seek 後の present 復帰が遅く、また遅れて seek… と自己増殖の seek ループ＝映像 plane の
 * ガクつきになる。閾値を大きくして decode lag の追従は play() に委ね、seek 連鎖を断つ。
 */
export const PLAYBACK_RESYNC_THRESHOLD_SEC = 0.5; // ≈15 frames @30fps

/**
 * フレーム整列 target（k/fps）から **実際に seek すべき時刻** を返す。
 * 境界ちょうどへ seek すると float 丸めで currentTime が境界をわずかに下回り、
 * 前フレームが選ばれる（k≡2 mod 3 等で every-Nth 重複 = もっさり）。
 * フレーム区間の中央へ seek して目的フレームを確実に選ぶ。
 * scrub（preview 停止）と export 双方が同一フレームを表示するための単一の正（INV-2）。
 */
export function videoSeekTargetSec(frameAlignedSec: number, fps: number): number {
  return frameAlignedSec + videoSeekThresholdSec(fps);
}

/**
 * export 専用: 各フレームを **決定論 seek** で目的フレームへ合わせる。
 * かつて play() でデコードを進めていたが、play は実時間進行のため export ループの
 * 離散フレーム処理とズレ、ターゲットを行き過ぎ→逆行 seek→再度行き過ぎ、で
 * フレームが前後に振動（ちらつき）し INV-2（フレーム決定論）を破る。
 * 常に pause + フレーム中央へ seek し、waitForVideoFrame で present を待つ。
 */
function syncVideoElementExportStep(
  video: HTMLVideoElement,
  rawTargetSec: number,
  fps: number,
): void {
  const targetSec = clampToMediaEnd(rawTargetSec, video.duration, fps);
  const halfFrame = videoSeekThresholdSec(fps);
  const seekTo = videoSeekTargetSec(targetSec, fps);
  setVideoPlaybackRate(video, 1);
  try {
    video.muted = true;
    if (!video.paused) video.pause();
    if (Math.abs(video.currentTime - seekTo) > halfFrame) {
      trackExportSeek(video, seekTo, fps);
      video.currentTime = seekTo;
    }
  } catch {
    /* pause/seek best-effort */
  }
}

/** 映像先行がこのフレーム数を超えたら、その動画だけ pause してタイムラインを待つ。 */
const LEAD_GATE_FRAMES = 5;
/** 追いつき seek の最短間隔。デコードが間に合わない動画を seek で止め続けないため。 */
const CATCH_UP_COOLDOWN_MS = 1000;
const MAX_SEEK_COMPENSATION_SEC = 3;

interface PlaybackSyncRecord {
  /** 進行中の seek を最初に観測した時刻。 */
  seekStartedMs: number | null;
  /** 直近の seek の所要時間。 */
  seekLatencySec: number;
  nextCatchUpMs: number;
  leadGated: boolean;
  lastTargetSec: number | null;
  lastCallMs: number;
}
const playbackSyncRecords = new WeakMap<HTMLVideoElement, PlaybackSyncRecord>();

function startPlaying(video: HTMLVideoElement): void {
  if (!video.paused) return;
  // pause/src 差し替えで reject されるのは正常系（次の sync で再試行する）。
  void Promise.resolve(video.play()).catch(() => {});
}

/**
 * 再生中の 1 動画の同期。要素ごとに独立して判断する（他の動画の遅れに巻き込まない）。
 *
 * 要点は「進行中の seek を同じ目的でやり直さない」こと。タイムラインは seek 中も進むので、
 * 差だけ見て seek し直すと、seek が PLAYBACK_RESYNC_THRESHOLD_SEC より長い動画（長 GOP / 4K）は
 * 永久に完了せず映像が固まる。
 */
function syncVideoElementPlayback(
  video: HTMLVideoElement,
  rawTargetSec: number,
  fps: number,
  options: VideoElementSyncOptions,
): void {
  const now = performance.now();
  const frameSec = 1 / Math.max(1, fps);
  const targetSec = clampToMediaEnd(rawTargetSec, video.duration, fps);
  let rec = playbackSyncRecords.get(video);
  if (!rec) {
    rec = {
      seekStartedMs: null, seekLatencySec: 0, nextCatchUpMs: 0,
      leadGated: false, lastTargetSec: null, lastCallMs: now,
    };
    playbackSyncRecords.set(video, rec);
  }
  // ループ復帰・playhead 移動。壁時計ぶんの前進（描画落ち）は不連続ではない。
  const jumped = rec.lastTargetSec !== null && (
    targetSec < rec.lastTargetSec - frameSec ||
    targetSec > rec.lastTargetSec + (now - rec.lastCallMs) / 1000 + PLAYBACK_RESYNC_THRESHOLD_SEC
  );
  rec.lastTargetSec = targetSec;
  rec.lastCallMs = now;

  // §11.4 video 内蔵音声: 再生中のみアンミュート（§11.7 forceMuted 中は autoplay ポリシー回避のため保留）。
  video.muted = options.forceMuted === true;

  const seekTo = (sec: number): void => {
    video.currentTime = sec;
    rec.seekStartedMs = now;
    rec.leadGated = false;
  };

  if (video.seeking) {
    rec.seekStartedMs ??= now;
    // seeking 中の currentTime は行き先。大きく外れた行き先（別クリップ・ループ前）だけやり直す。
    const wrongDestination = Math.abs(video.currentTime - targetSec) > PLAYBACK_RESYNC_THRESHOLD_SEC;
    if (wrongDestination && (jumped || options.forceSeek)) seekTo(targetSec);
    startPlaying(video);
    return;
  }
  if (rec.seekStartedMs !== null) {
    rec.seekLatencySec = (now - rec.seekStartedMs) / 1000;
    rec.nextCatchUpMs = now + Math.max(CATCH_UP_COOLDOWN_MS, rec.seekLatencySec * 3000);
    rec.seekStartedMs = null;
  }

  // ソース終端: 最終フレームで静止（play() し直すと先頭へ戻る）。
  if (rawTargetSec > targetSec && video.currentTime >= targetSec) return;

  // rVFC の値は seek 直後や長い非表示の後に古いままのことがある。離れすぎていたら信用しない。
  const presented = options.presentedSec;
  const clockSec = presented !== undefined &&
    Math.abs(presented - video.currentTime) <= PLAYBACK_RESYNC_THRESHOLD_SEC
    ? presented
    : video.currentTime;
  const lagSec = targetSec - clockSec;

  if (options.forceSeek && Math.abs(video.currentTime - targetSec) > videoSeekThresholdSec(fps)) {
    seekTo(targetSec);
    startPlaying(video);
    return;
  }
  if (Math.abs(lagSec) > PLAYBACK_RESYNC_THRESHOLD_SEC && (jumped || now >= rec.nextCatchUpMs)) {
    const compensation = options.compensateSeek && !jumped
      ? Math.min(MAX_SEEK_COMPENSATION_SEC, rec.seekLatencySec)
      : 0;
    seekTo(clampToMediaEnd(targetSec + compensation, video.duration, fps));
    startPlaying(video);
    return;
  }

  // 映像先行: seek せず、この動画だけ止めてタイムラインを待つ。
  if (rec.leadGated ? -lagSec > 0.5 * frameSec : -lagSec > LEAD_GATE_FRAMES * frameSec) {
    rec.leadGated = true;
    if (!video.paused) video.pause();
    return;
  }
  rec.leadGated = false;

  setVideoPlaybackRate(video, computePlaybackRateForSync(lagSec, fps, video.muted));
  if (video.paused && Math.abs(lagSec) > 1.5 * frameSec) seekTo(targetSec);
  startPlaying(video);
}

export function syncVideoElementTime(
  video: HTMLVideoElement,
  targetSec: number,
  fps: number,
  options: VideoElementSyncOptions,
): void {
  if (!Number.isFinite(targetSec) || targetSec < 0) return;

  if (options.exportStep) {
    setVideoPlaybackRate(video, 1);
    syncVideoElementExportStep(video, targetSec, fps);
    return;
  }

  const seekThreshold = videoSeekThresholdSec(fps);

  if (options.playbackMode) {
    try {
      syncVideoElementPlayback(video, targetSec, fps, options);
    } catch {
      /* play/seek best-effort */
    }
    return;
  }

  playbackSyncRecords.delete(video);
  setVideoPlaybackRate(video, 1);
  // §11.4 video 内蔵音声: スクラブ・停止・warm-up は決定論のため常にミュート。
  try {
    video.muted = true;
  } catch {
    /* muted best-effort */
  }
  if (!video.paused) {
    try {
      video.pause();
    } catch {
      /* pause best-effort */
    }
  }
  // scrub も export と同じフレーム中央へ seek（preview↔export で同一フレーム表示・INV-2）。
  const scrubTo = videoSeekTargetSec(clampToMediaEnd(targetSec, video.duration, fps), fps);
  if (Math.abs(video.currentTime - scrubTo) <= seekThreshold) {
    return;
  }
  // inflight seek 中は currentTime を重ねず、最新の希望時刻だけ保持して seeked 後に追従する
  // （高速ドラッグの N 回 seek を実質 1〜2 回に畳み込み、デコーダ詰まりを解消）。
  if (video.seeking) {
    const state = scrubSeekState.get(video) ?? { pending: null, listening: false };
    state.pending = scrubTo;
    if (!state.listening) {
      state.listening = true;
      const onSeeked = (): void => {
        const s = scrubSeekState.get(video);
        if (!s) return;
        s.listening = false;
        const next = s.pending;
        s.pending = null;
        // settle 後も最新 target からズレていれば 1 回だけ追従。
        // この代入で再び seeking になっても、ドラッグ継続中の次の sync 呼び出しが
        // 同じ機構で listener を貼り直して追従する。
        if (next !== null && Math.abs(video.currentTime - next) > seekThreshold) {
          try {
            video.currentTime = next;
          } catch {
            /* seek best-effort */
          }
        }
      };
      video.addEventListener("seeked", onSeeked, { once: true });
    }
    scrubSeekState.set(video, state);
    return;
  }
  try {
    video.currentTime = scrubTo;
  } catch {
    /* seek best-effort */
  }
}
