#!/usr/bin/env python3
"""
oulo 4D Cinema FX Auto-Analyzer v3 (Turbo Parallel + Progressive WebVTT)
- Splits full-length movies into chunks and scans 4 chunks in parallel using FFmpeg (-skip_frame nokey).
- Atomically writes progressive .vtt updates after EVERY finished chunk so effects start working in ~3-5 seconds
  while the rest of the movie finishes in ~10-20 seconds.
"""

import argparse
import bisect
import concurrent.futures
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time

try:
    import numpy as np
except ImportError:
    np = None

try:
    from scipy.signal import butter, sosfilt
except ImportError:
    butter = None
    sosfilt = None

_print_lock = threading.Lock()


def emit_progress(pct: int, analyzed_sec: float, total_sec: float, stage: str, cue_count: int = 0, partial_ready: bool = False):
    payload = {
        "pct": max(0, min(100, int(pct))),
        "analyzedSec": round(max(0.0, float(analyzed_sec)), 1),
        "totalSec": round(max(0.0, float(total_sec)), 1),
        "stage": stage,
        "cueCount": int(cue_count),
        "partialReady": bool(partial_ready),
    }
    with _print_lock:
        print("PROGRESS " + json.dumps(payload, separators=(",", ":")), flush=True)


def fmt_vtt_time(sec: float) -> str:
    sec = max(0.0, float(sec))
    ms_total = int(round(sec * 1000.0))
    hrs = ms_total // 3600000
    rem = ms_total % 3600000
    mins = rem // 60000
    rem = rem % 60000
    secs = rem // 1000
    ms = rem % 1000
    return f"{hrs:02d}:{mins:02d}:{secs:02d}.{ms:03d}"


def build_http_header_args(url: str, referer: str = "", ua: str = "") -> list:
    is_http = url.startswith("http://") or url.startswith("https://")
    if not is_http:
        return []
    headers = []
    if ua:
        headers.append(f"User-Agent: {ua}")
    if referer:
        headers.append(f"Referer: {referer}")
    if headers:
        return ["-headers", "\r\n".join(headers) + "\r\n"]
    return []


def probe_duration_sec(url: str, referer: str, ua: str) -> float:
    if not shutil.which("ffprobe"):
        return 0.0
    cmd = ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1"]
    cmd += build_http_header_args(url, referer, ua)
    cmd += [url]
    try:
        out = subprocess.check_output(cmd, stderr=subprocess.DEVNULL, timeout=12).decode("utf-8", "ignore").strip()
        val = float(out)
        if math.isfinite(val) and 1.0 < val < 86400.0:
            return val
    except Exception:
        pass
    return 0.0


def detect_audio_cues(pcm_path: str, time_offset: float = 0.0):
    if not os.path.exists(pcm_path) or np is None:
        return [], 0.0
    sr = 4000
    hop_sec = 0.05  # 50ms resolution
    hop = int(sr * hop_sec)  # 200 samples

    file_size = os.path.getsize(pcm_path)
    n_samples = file_size // 2
    if n_samples < sr:
        return [], 0.0

    duration = n_samples / float(sr)
    audio = np.fromfile(pcm_path, dtype=np.int16, count=n_samples).astype(np.float32) / 32768.0
    n_frames = len(audio) // hop
    if n_frames < 20:
        return [], duration

    if butter is not None and sosfilt is not None:
        sos_sub = butter(3, [24.0 / (sr * 0.5), 95.0 / (sr * 0.5)], btype="bandpass", output="sos")
        sos_crack = butter(3, [850.0 / (sr * 0.5), 1850.0 / (sr * 0.5)], btype="bandpass", output="sos")
        sub_sig = sosfilt(sos_sub, audio)
        crack_sig = sosfilt(sos_crack, audio)
    else:
        k = np.ones(18, dtype=np.float32) / 18.0
        sub_sig = np.convolve(audio, k, mode="same")
        crack_sig = audio - sub_sig

    sub_frames = sub_sig[: n_frames * hop].reshape(n_frames, hop)
    crack_frames = crack_sig[: n_frames * hop].reshape(n_frames, hop)
    full_frames = audio[: n_frames * hop].reshape(n_frames, hop)

    sub_rms = np.sqrt(np.mean(sub_frames * sub_frames, axis=1) + 1e-12)
    crack_rms = np.sqrt(np.mean(crack_frames * crack_frames, axis=1) + 1e-12)
    full_rms = np.sqrt(np.mean(full_frames * full_frames, axis=1) + 1e-12)

    win = 90
    kernel = np.ones(win, dtype=np.float32) / float(win)
    sub_base = np.convolve(sub_rms, kernel, mode="same")
    crack_base = np.convolve(crack_rms, kernel, mode="same")

    sub_p95 = float(np.percentile(sub_rms, 95))
    sub_p99 = float(np.percentile(sub_rms, 99.2))
    crack_p99 = float(np.percentile(crack_rms, 99.2))

    cues = []
    last_exp_t = -9.0
    last_bass_t = -9.0
    last_shot_t = -9.0

    for i in range(4, n_frames - 4):
        t_local = i * hop_sec
        t = time_offset + t_local
        sr_val = float(sub_rms[i])
        sb_val = float(sub_base[i])
        cr_val = float(crack_rms[i])
        cb_val = float(crack_base[i])

        # 1. Explosion / massive sub-bass impact
        exp_thresh = max(0.052, sb_val * 2.3, sub_p95 * 1.15)
        if sr_val > exp_thresh and sr_val >= float(sub_rms[i - 1]) and sr_val >= float(sub_rms[i + 1]):
            if t - last_exp_t >= 1.5:
                norm = min(1.0, max(0.55, (sr_val - exp_thresh * 0.6) / max(0.04, sub_p99 - exp_thresh * 0.5 + 0.04)))
                is_massive = sr_val > max(exp_thresh * 1.25, sub_p99 * 0.85) or (float(full_rms[i]) > 0.15)
                if is_massive:
                    last_exp_t = t
                    last_bass_t = t
                    cues.append({
                        "start": t,
                        "end": t + 0.72,
                        "type": "explosion",
                        "intensity": round(min(1.0, norm), 2),
                        "rgb": [255, 118, 36],
                        "haptic": "explosion",
                    })
                    continue

        # 2. Punchy sub-bass drop
        bass_thresh = max(0.044, sb_val * 2.05, sub_p95 * 0.96)
        if sr_val > bass_thresh and sr_val >= float(sub_rms[i - 1]) and sr_val >= float(sub_rms[i + 1]):
            if t - last_bass_t >= 1.1 and t - last_exp_t >= 1.0:
                last_bass_t = t
                norm = min(0.85, max(0.45, sr_val / max(0.08, sub_p99)))
                cues.append({
                    "start": t,
                    "end": t + 0.42,
                    "type": "bass",
                    "intensity": round(norm, 2),
                    "rgb": [255, 155, 65],
                    "haptic": "bass",
                })
                continue

        # 3. Sharp gunshot / crack transient
        shot_thresh = max(0.05, cb_val * 3.1, crack_p99 * 0.90)
        prev_quiet = float(np.mean(crack_rms[max(0, i - 3): i]))
        if cr_val > shot_thresh and cr_val > prev_quiet * 2.35 and cr_val >= float(crack_rms[i + 1]):
            if t - last_shot_t >= 0.55 and t - last_exp_t >= 0.5:
                last_shot_t = t
                norm = min(1.0, max(0.55, cr_val / max(0.08, crack_p99 * 1.15)))
                cues.append({
                    "start": t,
                    "end": t + 0.28,
                    "type": "gunshot",
                    "intensity": round(norm, 2),
                    "rgb": [255, 224, 156],
                    "haptic": "gunshot",
                })

    return cues, duration


def detect_video_cues(rgb_path: str, time_offset: float = 0.0):
    if not os.path.exists(rgb_path) or np is None:
        return [], []
    w, h = 32, 18
    frame_bytes = w * h * 3
    file_size = os.path.getsize(rgb_path)
    n_frames = file_size // frame_bytes
    if n_frames < 2:
        return [], []

    raw = np.fromfile(rgb_path, dtype=np.uint8, count=n_frames * frame_bytes).reshape(n_frames, h, w, 3)
    crop = raw[:, 2 : h - 2, 2 : w - 2, :]
    means = crop.mean(axis=(1, 2))

    palette_timeline = []
    video_cues = []
    prev_luma = None
    prev_rgb = None
    last_flash_t = -9.0
    last_scene_t = -9.0

    for i in range(n_frames):
        t = time_offset + float(i)
        r, g, b = float(means[i, 0]), float(means[i, 1]), float(means[i, 2])
        luma = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255.0
        mx = max(r, g, b, 1.0)
        boost = min(1.65, 225.0 / mx) if mx > 24 else 1.0
        rgb = [
            int(min(255, max(0, round(r * boost)))),
            int(min(255, max(0, round(g * boost)))),
            int(min(255, max(0, round(b * boost)))),
        ]
        palette_timeline.append((t, rgb, luma))

        if prev_luma is not None and prev_rgb is not None:
            dluma = luma - prev_luma
            drgb = math.sqrt(
                ((r - prev_rgb[0]) / 255.0) ** 2
                + ((g - prev_rgb[1]) / 255.0) ** 2
                + ((b - prev_rgb[2]) / 255.0) ** 2
            )
            if dluma >= 0.25 and luma >= 0.40 and (t - last_flash_t >= 1.5):
                last_flash_t = t
                video_cues.append({
                    "start": t,
                    "end": t + 0.38,
                    "type": "flash",
                    "intensity": round(min(1.0, max(0.55, dluma * 1.9)), 2),
                    "rgb": rgb,
                    "haptic": "flash",
                })
            elif drgb >= 0.25 and (t - last_scene_t >= 4.0) and mx > 28:
                last_scene_t = t
                video_cues.append({
                    "start": t,
                    "end": t + 0.6,
                    "type": "scene",
                    "intensity": round(min(0.85, max(0.35, drgb * 1.4)), 2),
                    "rgb": rgb,
                })

        prev_luma = luma
        prev_rgb = (r, g, b)

    return video_cues, palette_timeline


def enrich_cues_with_palette(audio_cues, palette_timeline):
    if not palette_timeline:
        return audio_cues
    times = [p[0] for p in palette_timeline]
    for cue in audio_cues:
        idx = bisect.bisect_left(times, cue["start"])
        if idx >= len(palette_timeline):
            idx = len(palette_timeline) - 1
        elif idx > 0 and abs(times[idx - 1] - cue["start"]) < abs(times[idx] - cue["start"]):
            idx -= 1
        rgb = palette_timeline[idx][1]
        if sum(rgb) > 45:
            cue["rgb"] = rgb
    return audio_cues


def balance_cues_across_movie(cues, duration: float, max_total: int = 2400):
    if len(cues) <= max_total:
        cues.sort(key=lambda c: c["start"])
        return cues
    priority = {"explosion": 4, "flash": 3, "gunshot": 3, "bass": 2, "scene": 1}
    bucket_sec = max(60.0, duration / 60.0) if duration > 60 else 60.0
    buckets = {}
    for c in cues:
        b = int(c["start"] // bucket_sec)
        buckets.setdefault(b, []).append(c)
    per_bucket = max(12, max_total // max(1, len(buckets)))
    kept = []
    for b in sorted(buckets.keys()):
        arr = buckets[b]
        arr.sort(key=lambda c: (priority.get(c["type"], 0), c.get("intensity", 0)), reverse=True)
        kept.extend(arr[:per_bucket])
    kept.sort(key=lambda c: c["start"])
    return kept[:max_total]


def write_webvtt(cues, out_path: str, duration: float, is_final: bool = True):
    balanced = balance_cues_across_movie(list(cues), duration, max_total=2400)
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    tmp_path = f"{out_path}.{os.getpid()}.tmp"
    tag = "v3" if is_final else "v3-partial"
    with open(tmp_path, "w", encoding="utf-8") as f:
        f.write("WEBVTT\n")
        f.write(f"NOTE oulo-fx {tag} cues={len(balanced)} duration={round(duration, 1)}\n\n")
        for c in balanced:
            st = fmt_vtt_time(c["start"])
            en = fmt_vtt_time(max(c["start"] + 0.18, c["end"]))
            payload = {
                "type": c["type"],
                "intensity": c["intensity"],
                "rgb": c.get("rgb", [255, 128, 40]),
            }
            if c.get("haptic"):
                payload["haptic"] = c["haptic"]
            f.write(f"{st} --> {en}\n")
            f.write(json.dumps(payload, separators=(",", ":")) + "\n\n")
    os.replace(tmp_path, out_path)
    return len(balanced)


def run_chunk_worker(chunk_idx: int, start_sec: float, chunk_len: float, url: str, referer: str, ua: str, tmp_dir: str, progress_map: dict, progress_cb, timeout_sec: int = 120):
    """Extract & analyze a single time slice of the movie in parallel."""
    pcm_path = os.path.join(tmp_dir, f"c{chunk_idx}.pcm")
    rgb_path = os.path.join(tmp_dir, f"c{chunk_idx}.rgb")
    is_http = url.startswith("http://") or url.startswith("https://")

    cmd = ["ffmpeg", "-y", "-nostdin", "-loglevel", "error"]
    if is_http:
        cmd += [
            "-reconnect", "1",
            "-reconnect_streamed", "1",
            "-reconnect_delay_max", "2",
            "-rw_timeout", "18000000",
        ]
        cmd += build_http_header_args(url, referer, ua)

    if start_sec > 0.05:
        cmd += ["-ss", f"{start_sec:.2f}"]
    cmd += [
        "-skip_frame", "nokey",
        "-i", url,
        "-t", f"{chunk_len:.2f}",
        "-progress", "pipe:1",
        "-map", "0:a:0?", "-ac", "1", "-ar", "4000", "-f", "s16le", pcm_path,
        "-map", "0:v:0?", "-threads", "1", "-vf", "fps=1,scale=32:18:flags=fast_bilinear", "-pix_fmt", "rgb24", "-f", "rawvideo", rgb_path,
    ]

    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1)
    t0 = time.monotonic()
    last_ping = 0.0
    local_sec = 0.0

    try:
        for line in proc.stdout:
            if time.monotonic() - t0 > timeout_sec:
                proc.kill()
                break
            line = line.strip()
            if line.startswith("out_time_us="):
                try:
                    us = int(line.split("=", 1)[1])
                    if us > 0:
                        local_sec = min(chunk_len, us / 1_000_000.0)
                except ValueError:
                    pass
            elif line.startswith("progress="):
                now = time.monotonic()
                if now - last_ping >= 0.7 or line == "progress=end":
                    last_ping = now
                    progress_map[chunk_idx] = chunk_len if line == "progress=end" else local_sec
                    progress_cb()
        try:
            proc.wait(timeout=4)
        except subprocess.TimeoutExpired:
            proc.kill()
    finally:
        if proc.stdout:
            proc.stdout.close()
        if proc.stderr:
            proc.stderr.close()

    audio_cues, audio_dur = detect_audio_cues(pcm_path, time_offset=start_sec)
    video_cues, palette = detect_video_cues(rgb_path, time_offset=start_sec)
    enrich_cues_with_palette(audio_cues, palette)

    # Free chunk temp files immediately to keep /tmp footprint tiny
    for p in (pcm_path, rgb_path):
        try:
            if os.path.exists(p):
                os.unlink(p)
        except Exception:
            pass

    progress_map[chunk_idx] = max(chunk_len, audio_dur)
    return {
        "chunkIdx": chunk_idx,
        "cues": audio_cues + video_cues,
        "audioCues": len(audio_cues),
        "videoCues": len(video_cues),
        "dur": max(audio_dur, local_sec),
    }


def extract_single_pass_fallback(url: str, referer: str, ua: str, max_duration: int, total_sec: float, tmp_dir: str, out_path: str):
    pcm_path = os.path.join(tmp_dir, "single.pcm")
    rgb_path = os.path.join(tmp_dir, "single.rgb")
    progress_map = {0: 0.0}
    last_emit = [0.0]

    def on_prog():
        now = time.monotonic()
        if now - last_emit[0] < 0.75:
            return
        last_emit[0] = now
        cur = progress_map[0]
        if total_sec > 1.0:
            pct = int(min(92, max(3, round((cur / total_sec) * 92.0))))
        else:
            pct = int(min(84, max(5, round(5 + 79 * (1 - math.exp(-cur / 1800.0))))))
        emit_progress(pct, cur, max(total_sec, cur), "scanning", 0, False)

    res = run_chunk_worker(0, 0.0, float(max_duration), url, referer, ua, tmp_dir, progress_map, on_prog, timeout_sec=280)
    duration = max(res["dur"], total_sec if res["dur"] > 0 else 0.0)
    count = write_webvtt(res["cues"], out_path, duration, is_final=True)
    return count, res["audioCues"], res["videoCues"], duration


def main():
    parser = argparse.ArgumentParser(description="oulo 4D FX Turbo Parallel Analyzer v3 -> WebVTT")
    parser.add_argument("--url", required=True, help="Media URL or local path")
    parser.add_argument("--out", required=True, help="Output .vtt file path")
    parser.add_argument("--referer", default="", help="Optional HTTP Referer")
    parser.add_argument("--ua", default="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
    parser.add_argument("--duration", type=float, default=0.0, help="Known media duration hint in seconds")
    parser.add_argument("--max-duration", type=int, default=14400)
    parser.add_argument("--workers", type=int, default=4, help="Parallel FFmpeg workers")
    args = parser.parse_args()

    if not shutil.which("ffmpeg"):
        print(json.dumps({"ok": False, "error": "ffmpeg_not_found"}))
        sys.exit(2)

    t_start = time.monotonic()
    total_sec = float(args.duration or 0.0)
    if total_sec <= 1.0:
        total_sec = probe_duration_sec(args.url, args.referer, args.ua)
    if total_sec > args.max_duration:
        total_sec = float(args.max_duration)

    tmp_dir = tempfile.mkdtemp(prefix="oulo_fx_")
    emit_progress(2, 0.0, total_sec, "scanning", 0, False)

    try:
        # Use parallel chunking for any video >= 3 minutes with known duration!
        if total_sec >= 180.0:
            # 8-12 chunks across 4 parallel workers: Chunk 0 finishes in ~3-5s for instant progressive effects!
            num_chunks = min(12, max(6, int(math.ceil(total_sec / 480.0))))
            chunk_len = total_sec / float(num_chunks)
            chunks = [(i, i * chunk_len, min(chunk_len + 0.5, total_sec - i * chunk_len)) for i in range(num_chunks)]

            progress_map = {i: 0.0 for i in range(num_chunks)}
            all_cues = []
            total_audio_cues = 0
            total_video_cues = 0
            completed_chunks = 0
            vtt_lock = threading.Lock()
            last_prog_emit = [0.0]

            def emit_live_scan_progress():
                now = time.monotonic()
                if now - last_prog_emit[0] < 0.7:
                    return
                last_prog_emit[0] = now
                done_sec = sum(progress_map.values())
                pct = int(min(96, max(3, round((done_sec / max(1.0, total_sec)) * 96.0))))
                emit_progress(pct, min(done_sec, total_sec), total_sec, "scanning", len(all_cues), len(all_cues) > 0)

            workers = max(1, min(int(args.workers or 4), num_chunks))
            with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
                futures = [
                    ex.submit(
                        run_chunk_worker,
                        idx, st, clen,
                        args.url, args.referer, args.ua, tmp_dir,
                        progress_map, emit_live_scan_progress, 140
                    )
                    for (idx, st, clen) in chunks
                ]
                for fut in concurrent.futures.as_completed(futures):
                    res = fut.result()
                    completed_chunks += 1
                    with vtt_lock:
                        all_cues.extend(res["cues"])
                        total_audio_cues += res["audioCues"]
                        total_video_cues += res["videoCues"]
                        # Write progressive WebVTT immediately so browser can use effects while remaining chunks finish!
                        is_last = (completed_chunks >= num_chunks)
                        if all_cues or is_last:
                            cur_count = write_webvtt(all_cues, args.out, total_sec, is_final=is_last)
                        else:
                            cur_count = 0
                        done_sec = min(total_sec, sum(progress_map.values()))
                        pct = 100 if is_last else int(min(98, max(5, round((done_sec / max(1.0, total_sec)) * 97.0))))
                        emit_progress(pct, done_sec, total_sec, "done" if is_last else "scanning", cur_count, cur_count > 0)

            count = write_webvtt(all_cues, args.out, total_sec, is_final=True)
            elapsed = round(time.monotonic() - t_start, 2)
            print(json.dumps({
                "ok": True,
                "cueCount": count,
                "audioCues": total_audio_cues,
                "videoCues": total_video_cues,
                "duration": round(total_sec, 1),
                "chunks": num_chunks,
                "workers": workers,
                "elapsedSec": elapsed,
            }), flush=True)
        else:
            count, a_cnt, v_cnt, dur = extract_single_pass_fallback(
                args.url, args.referer, args.ua, args.max_duration, total_sec, tmp_dir, args.out
            )
            emit_progress(100, dur, max(total_sec, dur), "done", count, count > 0)
            elapsed = round(time.monotonic() - t_start, 2)
            print(json.dumps({
                "ok": True,
                "cueCount": count,
                "audioCues": a_cnt,
                "videoCues": v_cnt,
                "duration": round(dur, 1),
                "chunks": 1,
                "workers": 1,
                "elapsedSec": elapsed,
            }), flush=True)
    finally:
        try:
            shutil.rmtree(tmp_dir, ignore_errors=True)
        except Exception:
            pass


if __name__ == "__main__":
    main()
