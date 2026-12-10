#!/usr/bin/env python3
"""
oulo 4D Cinema FX Auto-Analyzer
Streams audio & downsampled video via FFmpeg into NumPy/SciPy DSP detectors
and generates a millisecond-accurate WebVTT (<track kind="metadata">) cue file
for explosions, gunshots, sub-bass impacts, sudden flashes, and scene colors.
"""

import argparse
import json
import math
import os
import shutil
import subprocess
import sys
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


def build_ffmpeg_input_args(url: str, referer: str = "", ua: str = "") -> list:
    args = ["ffmpeg", "-nostdin", "-loglevel", "error"]
    is_http = url.startswith("http://") or url.startswith("https://")
    if is_http:
        args += [
            "-reconnect", "1",
            "-reconnect_streamed", "1",
            "-reconnect_delay_max", "2",
            "-rw_timeout", "15000000",
        ]
        headers = []
        if ua:
            headers.append(f"User-Agent: {ua}")
        if referer:
            headers.append(f"Referer: {referer}")
        if headers:
            args += ["-headers", "\r\n".join(headers) + "\r\n"]
    args += ["-i", url]
    return args


def analyze_audio_fx(url: str, referer: str, ua: str, max_duration: int, timeout_sec: int = 50):
    """Stream 4kHz mono PCM via FFmpeg and detect explosions, gunshots, and sub-bass hits."""
    sr = 4000
    hop_sec = 0.05  # 50ms resolution
    hop = int(sr * hop_sec)  # 200 samples

    cmd = build_ffmpeg_input_args(url, referer, ua) + [
        "-vn", "-sn", "-dn",
        "-ac", "1",
        "-ar", str(sr),
        "-f", "s16le",
        "-t", str(max_duration),
        "pipe:1",
    ]

    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    chunks = []
    total_bytes = 0
    max_bytes = sr * 2 * max_duration
    t0 = time.monotonic()

    try:
        while True:
            if time.monotonic() - t0 > timeout_sec:
                proc.kill()
                break
            block = proc.stdout.read(65536)
            if not block:
                break
            chunks.append(block)
            total_bytes += len(block)
            if total_bytes >= max_bytes:
                proc.kill()
                break
        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            proc.kill()
    finally:
        if proc.stdout:
            proc.stdout.close()
        if proc.stderr:
            proc.stderr.close()

    raw = b"".join(chunks)
    n_samples = (len(raw) // 2)
    if n_samples < sr:
        return [], 0.0

    duration = n_samples / float(sr)
    cues = []

    if np is None:
        return cues, duration

    audio = np.frombuffer(raw[: n_samples * 2], dtype=np.int16).astype(np.float32) / 32768.0
    n_frames = len(audio) // hop
    if n_frames < 20:
        return cues, duration

    # Filter into Sub-Bass (24..95 Hz) and Sharp Crack/Gunshot (850..1900 Hz)
    if butter is not None and sosfilt is not None:
        sos_sub = butter(3, [24.0 / (sr * 0.5), 95.0 / (sr * 0.5)], btype="bandpass", output="sos")
        sos_crack = butter(3, [850.0 / (sr * 0.5), 1850.0 / (sr * 0.5)], btype="bandpass", output="sos")
        sub_sig = sosfilt(sos_sub, audio)
        crack_sig = sosfilt(sos_crack, audio)
    else:
        # Lightweight fallback without scipy: simple moving average lowpass & difference highpass
        k = np.ones(18, dtype=np.float32) / 18.0
        sub_sig = np.convolve(audio, k, mode="same")
        crack_sig = audio - sub_sig

    sub_frames = sub_sig[: n_frames * hop].reshape(n_frames, hop)
    crack_frames = crack_sig[: n_frames * hop].reshape(n_frames, hop)
    full_frames = audio[: n_frames * hop].reshape(n_frames, hop)

    sub_rms = np.sqrt(np.mean(sub_frames * sub_frames, axis=1) + 1e-12)
    crack_rms = np.sqrt(np.mean(crack_frames * crack_frames, axis=1) + 1e-12)
    full_rms = np.sqrt(np.mean(full_frames * full_frames, axis=1) + 1e-12)

    # Adaptive sliding baseline (~4 sec window = 80 frames)
    win = 80
    kernel = np.ones(win, dtype=np.float32) / float(win)
    sub_base = np.convolve(sub_rms, kernel, mode="same")
    crack_base = np.convolve(crack_rms, kernel, mode="same")

    # Global quantiles to adapt to quiet/loud movies automatically
    sub_p95 = float(np.percentile(sub_rms, 95))
    sub_p99 = float(np.percentile(sub_rms, 99.2))
    crack_p99 = float(np.percentile(crack_rms, 99.2))

    last_exp_t = -9.0
    last_bass_t = -9.0
    last_shot_t = -9.0

    for i in range(4, n_frames - 4):
        t = i * hop_sec
        sr_val = float(sub_rms[i])
        sb_val = float(sub_base[i])
        cr_val = float(crack_rms[i])
        cb_val = float(crack_base[i])

        # 1. Explosion / massive sub-bass impact
        exp_thresh = max(0.055, sb_val * 2.35, sub_p95 * 1.18)
        if sr_val > exp_thresh and sr_val >= float(sub_rms[i - 1]) and sr_val >= float(sub_rms[i + 1]):
            if t - last_exp_t >= 1.35:
                norm = min(1.0, max(0.55, (sr_val - exp_thresh * 0.6) / max(0.04, sub_p99 - exp_thresh * 0.5 + 0.04)))
                is_massive = sr_val > max(exp_thresh * 1.28, sub_p99 * 0.88) or (float(full_rms[i]) > 0.16)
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
        bass_thresh = max(0.045, sb_val * 2.05, sub_p95 * 0.96)
        if sr_val > bass_thresh and sr_val >= float(sub_rms[i - 1]) and sr_val >= float(sub_rms[i + 1]):
            if t - last_bass_t >= 0.85 and t - last_exp_t >= 0.85:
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

        # 3. Sharp gunshot / crack transient (high-mid spike with rapid onset over previous 150ms)
        shot_thresh = max(0.05, cb_val * 3.2, crack_p99 * 0.92)
        prev_quiet = float(np.mean(crack_rms[max(0, i - 3): i]))
        if cr_val > shot_thresh and cr_val > prev_quiet * 2.4 and cr_val >= float(crack_rms[i + 1]):
            if t - last_shot_t >= 0.48 and t - last_exp_t >= 0.45:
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


def analyze_video_fx(url: str, referer: str, ua: str, max_duration: int, timeout_sec: int = 55):
    """Stream downsampled 48x27 @ 1.5fps RGB frames via FFmpeg to extract flashes and scene RGB palette."""
    fps = 1.5
    w, h = 48, 27
    frame_bytes = w * h * 3

    cmd = build_ffmpeg_input_args(url, referer, ua) + [
        "-an", "-sn", "-dn",
        "-threads", "2",
        "-vf", f"fps={fps},scale={w}:{h}:flags=fast_bilinear",
        "-pix_fmt", "rgb24",
        "-f", "rawvideo",
        "-t", str(max_duration),
        "pipe:1",
    ]

    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    palette_timeline = []  # list of (t, [r,g,b], luma)
    video_cues = []

    prev_luma = None
    prev_rgb = None
    last_flash_t = -9.0
    last_scene_t = -9.0
    frame_idx = 0
    t0 = time.monotonic()

    try:
        while True:
            if time.monotonic() - t0 > timeout_sec:
                proc.kill()
                break
            buf = proc.stdout.read(frame_bytes)
            if not buf or len(buf) < frame_bytes:
                break
            t = frame_idx / fps
            frame_idx += 1

            if np is None:
                continue

            arr = np.frombuffer(buf, dtype=np.uint8).reshape(h, w, 3)
            # Crop 10% top/bottom to avoid baked-in letterbox black bars
            crop = arr[3 : h - 3, 2 : w - 2, :]
            mean_rgb = crop.mean(axis=(0, 1))
            r, g, b = float(mean_rgb[0]), float(mean_rgb[1]), float(mean_rgb[2])
            luma = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255.0

            # Vivid accent color boost for Smart Home RGB output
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

                if dluma >= 0.26 and luma >= 0.42 and (t - last_flash_t >= 1.2):
                    last_flash_t = t
                    video_cues.append({
                        "start": t,
                        "end": t + 0.38,
                        "type": "flash",
                        "intensity": round(min(1.0, max(0.55, dluma * 1.9)), 2),
                        "rgb": rgb,
                        "haptic": "flash",
                    })
                elif drgb >= 0.25 and (t - last_scene_t >= 3.2) and mx > 28:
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

        try:
            proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            proc.kill()
    finally:
        if proc.stdout:
            proc.stdout.close()
        if proc.stderr:
            proc.stderr.close()

    return video_cues, palette_timeline


def enrich_cues_with_palette(audio_cues, palette_timeline):
    if not palette_timeline:
        return audio_cues
    times = [p[0] for p in palette_timeline]
    import bisect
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


def write_webvtt(cues, out_path: str, duration: float):
    # Sort and cap cleanly to keep VTT compact and crisp
    cues.sort(key=lambda c: (c["start"], 0 if c["type"] == "explosion" else 1))
    if len(cues) > 1200:
        # Prioritize explosions, flashes, gunshots, then strongest bass/scene cues
        priority = {"explosion": 4, "flash": 3, "gunshot": 3, "bass": 2, "scene": 1}
        cues.sort(key=lambda c: (priority.get(c["type"], 0), c.get("intensity", 0)), reverse=True)
        cues = cues[:1200]
        cues.sort(key=lambda c: c["start"])

    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    tmp_path = out_path + ".tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        f.write("WEBVTT\n")
        f.write(f"NOTE oulo-fx v1 cues={len(cues)} duration={round(duration, 1)}\n\n")
        for c in cues:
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
    return len(cues)


def main():
    parser = argparse.ArgumentParser(description="oulo 4D FX Analyzer -> WebVTT")
    parser.add_argument("--url", required=True, help="Media URL or local path")
    parser.add_argument("--out", required=True, help="Output .vtt file path")
    parser.add_argument("--referer", default="", help="Optional HTTP Referer")
    parser.add_argument("--ua", default="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
    parser.add_argument("--max-duration", type=int, default=10800)
    parser.add_argument("--skip-video", action="store_true")
    args = parser.parse_args()

    if not shutil.which("ffmpeg"):
        print(json.dumps({"ok": False, "error": "ffmpeg_not_found"}))
        sys.exit(2)

    t_start = time.monotonic()
    audio_cues, duration = analyze_audio_fx(args.url, args.referer, args.ua, args.max_duration, timeout_sec=50)
    video_cues = []
    palette = []
    if not args.skip_video and duration > 0:
        video_cues, palette = analyze_video_fx(args.url, args.referer, args.ua, min(args.max_duration, int(duration) + 10), timeout_sec=55)
        enrich_cues_with_palette(audio_cues, palette)

    all_cues = audio_cues + video_cues
    count = write_webvtt(all_cues, args.out, duration)
    elapsed = round(time.monotonic() - t_start, 2)
    print(json.dumps({
        "ok": True,
        "cueCount": count,
        "audioCues": len(audio_cues),
        "videoCues": len(video_cues),
        "duration": round(duration, 1),
        "elapsedSec": elapsed,
    }))


if __name__ == "__main__":
    main()
