#!/usr/bin/env python3
"""
oulo 4D Cinema FX AI Auto-Analyzer v4 (YAMNet + CLIP Vision + Stereo DSP -> Progressive WebVTT)
- Model 1: YAMNet (AudioSet-521 TFLite) for semantic sound events (explosion, gunshot, thunder, rain, fire, heartbeat, scream, wind, ocean).
- Model 2: CLIP ViT-B/32 Vision (Quantized ONNX + precomputed scene_embeddings.npz) for visual scene atmosphere (fire, rain, snow, lightning, horror, neon, ocean).
- Stereo L/R 16kHz PCM + 1fps fast video palette -> all 8 4D cinema effects:
  stereo_sweep, shockwave (on explosion), lightning, atmosphere (particles), heartbeat,
  projector_beam (via scene/atmosphere), jumpscare, flash (with bloom).
- Parallel chunking with atomic progressive WebVTT updates so cues start firing in ~4-6s.
"""

import argparse
import bisect
import concurrent.futures
import csv
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request

try:
    import numpy as np
except ImportError:
    np = None

try:
    from scipy.signal import butter, sosfilt
except ImportError:
    butter = None
    sosfilt = None

try:
    from ai_edge_litert.interpreter import Interpreter as TFLiteInterpreter
except ImportError:
    try:
        from tflite_runtime.interpreter import Interpreter as TFLiteInterpreter
    except ImportError:
        TFLiteInterpreter = None

try:
    import onnxruntime as ort
except ImportError:
    ort = None

_print_lock = threading.Lock()
_clip_lock = threading.Lock()
_thread_local = threading.local()

ATMO_COLORS = {
    "fire": [255, 112, 34],
    "rain": [72, 148, 235],
    "snow": [185, 224, 255],
    "lightning": [210, 234, 255],
    "horror": [155, 22, 42],
    "neon": [196, 68, 255],
    "ocean": [34, 178, 214],
    "wind": [196, 224, 248],
    "neutral": [120, 140, 175],
}

CLIP_MEAN = None
CLIP_STD = None
if np is not None:
    CLIP_MEAN = np.array([0.48145466, 0.4578275, 0.40821073], dtype=np.float32).reshape(1, 1, 1, 3)
    CLIP_STD = np.array([0.26862954, 0.26130258, 0.27577711], dtype=np.float32).reshape(1, 1, 1, 3)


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


def is_hls_url(url: str) -> bool:
    low = (url or "").lower()
    if ".m3u8" in low or "format=hls" in low:
        return True
    if ("playlist" in low or "manifest" in low or "/hls/" in low) and not any(
        ext in low for ext in (".mp4", ".m4v", ".mkv", ".webm", ".mov", ".avi")
    ):
        return True
    return False


def build_http_header_args(url: str, referer: str = "", ua: str = "", origin: str = "") -> list:
    is_http = url.startswith("http://") or url.startswith("https://")
    if not is_http:
        return []
    headers = []
    if ua:
        headers.append(f"User-Agent: {ua}")
    if referer:
        headers.append(f"Referer: {referer}")
    if origin:
        headers.append(f"Origin: {origin}")
    if headers:
        return ["-headers", "\r\n".join(headers) + "\r\n"]
    return []


def probe_duration_sec(url: str, referer: str, ua: str, origin: str = "") -> float:
    if not shutil.which("ffprobe"):
        return 0.0
    cmd = ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1"]
    if is_hls_url(url):
        cmd += ["-allowed_extensions", "ALL"]
    cmd += build_http_header_args(url, referer, ua, origin)
    cmd += [url]
    try:
        out = subprocess.check_output(cmd, stderr=subprocess.DEVNULL, timeout=12).decode("utf-8", "ignore").strip()
        val = float(out)
        if math.isfinite(val) and 1.0 < val < 86400.0:
            return val
    except Exception:
        pass
    return 0.0


class AIModels:
    """Holds paths/sessions for Model 1 (YAMNet) and Model 2 (CLIP Vision) with graceful fallback."""

    def __init__(self, models_dir: str):
        self.models_dir = models_dir
        self.yamnet_path = os.path.join(models_dir, "yamnet", "yamnet.tflite")
        self.yamnet_csv = os.path.join(models_dir, "yamnet", "yamnet_class_map.csv")
        self.clip_onnx = os.path.join(models_dir, "vision", "vision_model_quantized.onnx")
        self.clip_emb = os.path.join(models_dir, "vision", "scene_embeddings.npz")

        self.yamnet_ready = False
        self.yamnet_groups = {}
        self.clip_ready = False
        self.clip_session = None
        self.clip_input_name = "pixel_values"
        self.clip_labels = []
        self.clip_text_embs = None

        self._init_yamnet_map()
        self._init_clip()

    def _init_yamnet_map(self):
        if TFLiteInterpreter is None or np is None:
            return
        if not (os.path.exists(self.yamnet_path) and os.path.exists(self.yamnet_csv)):
            return
        groups = {
            "explosion": [],
            "gunshot": [],
            "thunder": [],
            "rain": [],
            "fire": [],
            "heartbeat": [],
            "scream": [],
            "wind": [],
            "ocean": [],
            "music": [],
            "speech": [],
        }
        try:
            with open(self.yamnet_csv, "r", encoding="utf-8") as f:
                reader = csv.DictReader(f)
                for row in reader:
                    idx = int(row["index"])
                    name = (row.get("display_name") or "").lower()
                    if any(k in name for k in ("explosion", "boom", "burst, pop", "fireworks", "artillery", "eruption")):
                        groups["explosion"].append(idx)
                    if any(k in name for k in ("gunshot", "gunfire", "machine gun", "fusillade", "cap gun")):
                        groups["gunshot"].append(idx)
                    if "thunder" in name:
                        groups["thunder"].append(idx)
                    if any(k in name for k in ("rain", "raindrop", "downpour")):
                        groups["rain"].append(idx)
                    if name == "fire" or "crackle" in name:
                        groups["fire"].append(idx)
                    if "heart" in name and ("beat" in name or "sound" in name):
                        groups["heartbeat"].append(idx)
                    if any(k in name for k in ("scream", "shriek")):
                        groups["scream"].append(idx)
                    if name == "wind" or "howl" in name or "wind noise" in name:
                        groups["wind"].append(idx)
                    if "ocean" in name or "waves, surf" in name:
                        groups["ocean"].append(idx)
                    if any(k in name for k in ("music", "drum", "singing", "choir", "orchestra", "guitar", "piano")):
                        groups["music"].append(idx)
                    if any(k in name for k in ("speech", "conversation", "narration", "laughter", "applause", "chatter", "hubbub")):
                        groups["speech"].append(idx)
            # Smoke test interpreter creation on main thread
            interp = TFLiteInterpreter(model_path=self.yamnet_path, num_threads=1)
            interp.allocate_tensors()
            self.yamnet_groups = {k: np.array(v, dtype=np.int32) for k, v in groups.items() if v}
            self.yamnet_ready = True
        except Exception:
            self.yamnet_ready = False

    def _get_thread_yamnet(self):
        if not self.yamnet_ready:
            return None
        inst = getattr(_thread_local, "yamnet", None)
        if inst is None:
            interp = TFLiteInterpreter(model_path=self.yamnet_path, num_threads=1)
            interp.allocate_tensors()
            in_d = interp.get_input_details()[0]
            out_d = interp.get_output_details()[0]
            inst = (interp, in_d["index"], out_d["index"])
            _thread_local.yamnet = inst
        return inst

    def _init_clip(self):
        if ort is None or np is None:
            return
        if not (os.path.exists(self.clip_onnx) and os.path.exists(self.clip_emb)):
            return
        try:
            so = ort.SessionOptions()
            so.intra_op_num_threads = min(2, max(1, os.cpu_count() or 1))
            so.inter_op_num_threads = 1
            so.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
            so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_BASIC
            sess = ort.InferenceSession(self.clip_onnx, sess_options=so, providers=["CPUExecutionProvider"])
            data = np.load(self.clip_emb, allow_pickle=False)
            labels = [str(x) for x in data["labels"].tolist()]
            embs = np.asarray(data["embeddings"], dtype=np.float32)
            # Ensure L2 normalized
            norms = np.linalg.norm(embs, axis=1, keepdims=True) + 1e-8
            embs = embs / norms
            self.clip_session = sess
            self.clip_input_name = sess.get_inputs()[0].name
            self.clip_labels = labels
            self.clip_text_embs = embs
            self.clip_ready = True
        except Exception:
            self.clip_ready = False

    def active_names(self) -> list:
        out = []
        if self.yamnet_ready:
            out.append("yamnet")
        if self.clip_ready:
            out.append("clip")
        return out

    def classify_mono16k_at(self, mono: "np.ndarray", center_sample: int) -> dict:
        """Frame-accurate YAMNet classification centered directly on a candidate DSP peak (3ms/call)."""
        if not self.yamnet_ready or mono is None or len(mono) < 15600:
            return {}
        inst = self._get_thread_yamnet()
        if inst is None:
            return {}
        interp, in_idx, out_idx = inst
        win_len = 15600
        start = max(0, min(len(mono) - win_len, int(center_sample) - win_len // 2))
        seg = np.ascontiguousarray(mono[start : start + win_len], dtype=np.float32)
        interp.set_tensor(in_idx, seg)
        interp.invoke()
        scores = interp.get_tensor(out_idx)
        vec = scores[0] if scores.ndim == 2 else scores.reshape(-1)
        return {k: float(np.max(vec[idxs])) for k, idxs in self.yamnet_groups.items()}

    def run_yamnet_on_mono16k(self, mono: "np.ndarray", time_offset: float, stride_sec: float = 2.5) -> list:
        """Classify 0.975s (15600-sample) audio windows every stride_sec."""
        if not self.yamnet_ready or mono is None or len(mono) < 15600:
            return []
        inst = self._get_thread_yamnet()
        if inst is None:
            return []
        interp, in_idx, out_idx = inst
        sr = 16000
        win_len = 15600
        stride = max(win_len // 2, int(sr * stride_sec))
        results = []
        pos = 0
        n = len(mono)
        while pos + win_len <= n:
            seg = np.ascontiguousarray(mono[pos : pos + win_len], dtype=np.float32)
            # Skip near-silent segments to save CPU
            if float(np.sqrt(np.mean(seg * seg))) >= 0.008:
                interp.set_tensor(in_idx, seg)
                interp.invoke()
                scores = interp.get_tensor(out_idx)
                if scores.ndim == 2:
                    vec = scores[0]
                else:
                    vec = scores.reshape(-1)
                grp = {}
                for k, idxs in self.yamnet_groups.items():
                    grp[k] = float(np.max(vec[idxs]))
                t = time_offset + (pos + win_len * 0.5) / float(sr)
                results.append((t, grp))
            pos += stride
        return results

    def run_clip_on_rgb224(self, clip_path: str, time_offset: float, clip_fps: float) -> list:
        """Classify 224x224 RGB frames with CLIP ViT-B/32 against scene_embeddings.npz."""
        if not self.clip_ready or not os.path.exists(clip_path) or np is None:
            return []
        frame_bytes = 224 * 224 * 3
        fsize = os.path.getsize(clip_path)
        n_frames = fsize // frame_bytes
        if n_frames < 1:
            return []
        raw = np.fromfile(clip_path, dtype=np.uint8, count=n_frames * frame_bytes).reshape(n_frames, 224, 224, 3)
        # Hard cap safety in case container timestamps emitted extra frames
        if n_frames > 36:
            idx = np.linspace(0, n_frames - 1, 36).astype(np.int32)
            raw = raw[idx]
            clip_fps = clip_fps * (36.0 / float(n_frames))
            n_frames = 36
        neutral_idx = self.clip_labels.index("neutral") if "neutral" in self.clip_labels else -1
        batch_size = 8
        results = []
        for start in range(0, n_frames, batch_size):
            batch = raw[start : start + batch_size].astype(np.float32) / 255.0
            batch = (batch - CLIP_MEAN) / CLIP_STD
            batch_nchw = np.ascontiguousarray(np.transpose(batch, (0, 3, 1, 2)), dtype=np.float32)
            with _clip_lock:
                outputs = self.clip_session.run(None, {self.clip_input_name: batch_nchw})
            # Prefer image_embeds (512-d) output; fallback to first 2D (B, 512) output
            emb = None
            for out in outputs:
                if out.ndim == 2 and out.shape[1] == self.clip_text_embs.shape[1]:
                    emb = out
                    break
            if emb is None:
                emb = outputs[0]
            norms = np.linalg.norm(emb, axis=1, keepdims=True) + 1e-8
            emb = emb / norms
            sims = emb @ self.clip_text_embs.T  # (B, num_labels)
            for bi in range(sims.shape[0]):
                idx_global = start + bi
                t = time_offset + (idx_global / max(0.01, clip_fps))
                row = sims[bi]
                neutral_score = float(row[neutral_idx]) if neutral_idx >= 0 else 0.20
                best_lbl = "neutral"
                best_sc = neutral_score
                for li, lbl in enumerate(self.clip_labels):
                    if lbl == "neutral":
                        continue
                    sc = float(row[li])
                    if sc > best_sc:
                        best_sc = sc
                        best_lbl = lbl
                margin = best_sc - neutral_score
                # Compute frame color/brightness sanity checks to eliminate false horror/snow labels
                frame_u8 = raw[idx_global]
                mr = float(frame_u8[:, :, 0].mean())
                mg = float(frame_u8[:, :, 1].mean())
                mb = float(frame_u8[:, :, 2].mean())
                luma = (0.2126 * mr + 0.7152 * mg + 0.0722 * mb) / 255.0

                accepted = False
                if best_lbl == "horror":
                    accepted = (best_sc >= 0.275 and margin >= 0.055 and luma <= 0.26)
                elif best_lbl == "snow":
                    accepted = (best_sc >= 0.272 and margin >= 0.048 and luma >= 0.34 and mb >= mr * 0.94)
                elif best_lbl == "fire":
                    accepted = (best_sc >= 0.262 and margin >= 0.042 and mr >= mb * 1.15)
                elif best_lbl == "neon":
                    accepted = (best_sc >= 0.272 and margin >= 0.050 and luma <= 0.45)
                elif best_lbl != "neutral":
                    accepted = (best_sc >= 0.265 and margin >= 0.045)

                if accepted:
                    conf = min(1.0, max(0.45, (best_sc - 0.21) * 6.5))
                    results.append((t, best_lbl, round(conf, 2)))
                else:
                    results.append((t, "neutral", 0.25))
        return results


def lookup_nearest_yamnet(yamnet_timeline: list, yamnet_times: list, t: float, max_dist: float = 2.5) -> dict:
    if not yamnet_timeline:
        return {}
    idx = bisect.bisect_left(yamnet_times, t)
    best = None
    best_d = max_dist
    for cand in (idx - 1, idx):
        if 0 <= cand < len(yamnet_timeline):
            d = abs(yamnet_times[cand] - t)
            if d <= best_d:
                best_d = d
                best = yamnet_timeline[cand][1]
    return best or {}


def detect_audio_and_ai_cues(pcm_path: str, time_offset: float, ai_models: AIModels):
    """Analyze 16kHz Stereo PCM: Stereo L/R sweep, DSP peaks, Jumpscare, Heartbeat + YAMNet AI fusion."""
    if not os.path.exists(pcm_path) or np is None:
        return [], 0.0, []
    sr = 16000
    hop_sec = 0.05  # 50ms resolution
    hop = int(sr * hop_sec)  # 800 samples per channel

    file_size = os.path.getsize(pcm_path)
    n_stereo_frames = file_size // 4  # 2 channels * 2 bytes (int16)
    if n_stereo_frames < sr:
        return [], 0.0, []

    duration = n_stereo_frames / float(sr)
    stereo = np.fromfile(pcm_path, dtype=np.int16, count=n_stereo_frames * 2).reshape(n_stereo_frames, 2)
    left = stereo[:, 0].astype(np.float32) / 32768.0
    right = stereo[:, 1].astype(np.float32) / 32768.0
    mono = (left + right) * 0.5

    # Run Model 1 (YAMNet) natively on 16kHz mono (2.5s stride keeps 3h movies <=12s CPU)
    yamnet_timeline = ai_models.run_yamnet_on_mono16k(mono, time_offset, stride_sec=2.5) if ai_models else []
    yamnet_times = [y[0] for y in yamnet_timeline]

    # Decimate 4x (16kHz -> 4kHz) for ultra-fast Butterworth DSP filtering
    mono_4k = mono[::4]
    sr_dsp = 4000
    hop_dsp = int(sr_dsp * hop_sec)  # 200 samples
    n_frames = min(len(mono_4k) // hop_dsp, n_stereo_frames // hop)
    if n_frames < 20:
        return [], duration, yamnet_timeline

    if butter is not None and sosfilt is not None:
        sos_sub = butter(3, [24.0 / (sr_dsp * 0.5), 95.0 / (sr_dsp * 0.5)], btype="bandpass", output="sos")
        sos_crack = butter(3, [850.0 / (sr_dsp * 0.5), 1850.0 / (sr_dsp * 0.5)], btype="bandpass", output="sos")
        sub_sig = sosfilt(sos_sub, mono_4k)
        crack_sig = sosfilt(sos_crack, mono_4k)
    else:
        k = np.ones(18, dtype=np.float32) / 18.0
        sub_sig = np.convolve(mono_4k, k, mode="same")
        crack_sig = mono_4k - sub_sig

    sub_frames = sub_sig[: n_frames * hop_dsp].reshape(n_frames, hop_dsp)
    crack_frames = crack_sig[: n_frames * hop_dsp].reshape(n_frames, hop_dsp)
    full_frames = mono_4k[: n_frames * hop_dsp].reshape(n_frames, hop_dsp)
    l_frames = left[: n_frames * hop].reshape(n_frames, hop)
    r_frames = right[: n_frames * hop].reshape(n_frames, hop)

    sub_rms = np.sqrt(np.mean(sub_frames * sub_frames, axis=1) + 1e-12)
    crack_rms = np.sqrt(np.mean(crack_frames * crack_frames, axis=1) + 1e-12)
    full_rms = np.sqrt(np.mean(full_frames * full_frames, axis=1) + 1e-12)
    l_rms = np.sqrt(np.mean(l_frames * l_frames, axis=1) + 1e-12)
    r_rms = np.sqrt(np.mean(r_frames * r_frames, axis=1) + 1e-12)

    pan_arr = (r_rms - l_rms) / (r_rms + l_rms + 1e-6)  # -1.0 (Left) .. +1.0 (Right)

    win = 90
    kernel = np.ones(win, dtype=np.float32) / float(win)
    sub_base = np.convolve(sub_rms, kernel, mode="same")
    crack_base = np.convolve(crack_rms, kernel, mode="same")

    sub_p95 = float(np.percentile(sub_rms, 95))
    sub_p99 = float(np.percentile(sub_rms, 99.2))
    crack_p99 = float(np.percentile(crack_rms, 99.2))
    full_p75 = float(np.percentile(full_rms, 75))

    cues = []
    last_exp_t = -9.0
    last_bass_t = -9.0
    last_shot_t = -9.0
    last_sweep_t = -9.0
    last_jump_t = -12.0
    last_thunder_t = -9.0
    last_heart_t = -12.0

    # A. Direct YAMNet semantic events (thunder/lightning, heartbeat) — aligned to exact local onset!
    for yt, yscores in yamnet_timeline:
        music_sc = yscores.get("music", 0.0)
        if yscores.get("thunder", 0.0) >= 0.30 and music_sc < 0.48 and (yt - last_thunder_t >= 4.0):
            # Snap timestamp to exact loudest audio onset within +-1.1s so lightning matches the exact crack
            center_f = int(round((yt - time_offset) / hop_sec))
            lo_f = max(0, center_f - 22)
            hi_f = min(n_frames, center_f + 22)
            if hi_f > lo_f:
                peak_f = lo_f + int(np.argmax(full_rms[lo_f:hi_f]))
                t_exact = time_offset + peak_f * hop_sec
            else:
                t_exact = yt
            last_thunder_t = t_exact
            sc = yscores["thunder"]
            cues.append({
                "start": max(time_offset, t_exact - 0.08),
                "end": t_exact + 1.05,
                "type": "lightning",
                "intensity": round(min(1.0, max(0.6, sc * 1.45)), 2),
                "rgb": [210, 234, 255],
                "haptic": "lightning",
                "bloom": True,
            })
        if yscores.get("heartbeat", 0.0) >= 0.28 and music_sc < 0.35 and (yt - last_heart_t >= 7.0):
            last_heart_t = yt
            sc = yscores["heartbeat"]
            cues.append({
                "start": max(time_offset, yt - 0.1),
                "end": yt + 4.4,
                "type": "heartbeat",
                "intensity": round(min(1.0, max(0.5, sc * 1.5)), 2),
                "rgb": [168, 20, 38],
                "haptic": "heartbeat",
            })

    # B. Frame-accurate DSP + Exact-Peak YAMNet AI Verification + Stereo L/R fusion (50ms grid)
    yamnet_on = bool(ai_models and ai_models.yamnet_ready)
    peak_ai_cache = {}

    def verify_peak_ai(frame_idx: int) -> dict:
        if not yamnet_on:
            return {}
        bucket = frame_idx // 4  # 200ms cache key so adjacent checks reuse exact inference
        if bucket not in peak_ai_cache:
            peak_ai_cache[bucket] = ai_models.classify_mono16k_at(mono, frame_idx * hop)
        return peak_ai_cache[bucket]

    for i in range(4, n_frames - 4):
        t = time_offset + i * hop_sec
        sr_val = float(sub_rms[i])
        sb_val = float(sub_base[i])
        cr_val = float(crack_rms[i])
        cb_val = float(crack_base[i])
        fr_val = float(full_rms[i])
        pan_val = float(np.mean(pan_arr[max(0, i - 1) : min(n_frames, i + 2)]))

        # 1. Jumpscare: genuine sudden spike from silence, verified by YAMNet (rejects normal music/dialogue cuts!)
        if i >= 34 and (t - last_jump_t >= 24.0):
            pre_quiet = float(np.mean(full_rms[i - 32 : i - 3]))
            if pre_quiet < 0.032 and fr_val >= 0.155 and (fr_val / max(pre_quiet, 0.004)) >= 7.2 and fr_val >= float(full_rms[i + 1]):
                yscores = verify_peak_ai(i)
                scream_sc = yscores.get("scream", 0.0)
                exp_sc = yscores.get("explosion", 0.0)
                mus_sc = yscores.get("music", 0.0)
                sp_sc = yscores.get("speech", 0.0)
                is_real_scare = (not yamnet_on) or (scream_sc >= 0.14) or (exp_sc >= 0.22 and mus_sc < 0.30) or (mus_sc < 0.20 and sp_sc < 0.26 and fr_val >= 0.22)
                if is_real_scare:
                    last_jump_t = t
                    norm = min(1.0, max(0.7, fr_val * 2.6 + scream_sc * 0.45))
                    cues.append({
                        "start": t,
                        "end": t + 0.45,
                        "type": "jumpscare",
                        "intensity": round(norm, 2),
                        "rgb": [255, 240, 246],
                        "haptic": "jumpscare",
                    })
                    continue

        # 2. Explosion + Shockwave (exact-peak YAMNet verification suppresses music drums & speech!)
        exp_thresh = max(0.056, sb_val * 2.35, sub_p95 * 1.15)
        if sr_val > exp_thresh and sr_val >= float(sub_rms[i - 1]) and sr_val >= float(sub_rms[i + 1]):
            if t - last_exp_t >= 2.2:
                yscores = verify_peak_ai(i)
                y_exp = yscores.get("explosion", 0.0)
                y_th = yscores.get("thunder", 0.0)
                y_mus = yscores.get("music", 0.0)
                y_sp = yscores.get("speech", 0.0)

                ai_confirmed = (y_exp >= 0.14) or (y_th >= 0.18)
                ai_rejected = yamnet_on and (not ai_confirmed) and (y_mus >= 0.30 or y_sp >= 0.38 or sr_val < max(0.092, sub_p99 * 0.96))

                if not ai_rejected:
                    norm = min(1.0, max(0.62, (sr_val - exp_thresh * 0.5) / max(0.04, sub_p99 - exp_thresh * 0.4 + 0.04) + y_exp * 0.35))
                    last_exp_t = t
                    last_bass_t = t
                    cue = {
                        "start": t,
                        "end": t + 0.78,
                        "type": "explosion",
                        "intensity": round(min(1.0, norm), 2),
                        "rgb": [255, 118, 36],
                        "haptic": "explosion",
                        "shockwave": ai_confirmed or norm >= 0.78,
                        "bloom": ai_confirmed or norm >= 0.80,
                    }
                    if abs(pan_val) >= 0.18:
                        cue["pan"] = round(max(-1.0, min(1.0, pan_val)), 2)
                    cues.append(cue)
                    continue

        # 3. Punchy sub-bass drop
        bass_thresh = max(0.052, sb_val * 2.2, sub_p95 * 1.05)
        if sr_val > bass_thresh and sr_val >= float(sub_rms[i - 1]) and sr_val >= float(sub_rms[i + 1]):
            if t - last_bass_t >= 1.6 and t - last_exp_t >= 1.2:
                last_bass_t = t
                norm = min(0.85, max(0.45, sr_val / max(0.09, sub_p99)))
                cue = {
                    "start": t,
                    "end": t + 0.42,
                    "type": "bass",
                    "intensity": round(norm, 2),
                    "rgb": [255, 155, 65],
                    "haptic": "bass",
                }
                if abs(pan_val) >= 0.22:
                    cue["pan"] = round(max(-1.0, min(1.0, pan_val)), 2)
                cues.append(cue)
                continue

        # 4. Sharp gunshot / crack transient (strict YAMNet verification eliminates speech/snare false positives!)
        shot_thresh = max(0.052, cb_val * 3.0, crack_p99 * 0.86)
        prev_quiet = float(np.mean(crack_rms[max(0, i - 3) : i]))
        if cr_val > shot_thresh and cr_val > prev_quiet * 2.3 and cr_val >= float(crack_rms[i + 1]):
            if t - last_shot_t >= 0.75 and t - last_exp_t >= 0.6:
                yscores = verify_peak_ai(i)
                y_shot = yscores.get("gunshot", 0.0)
                y_exp = yscores.get("explosion", 0.0)
                y_mus = yscores.get("music", 0.0)
                y_sp = yscores.get("speech", 0.0)
                is_real_shot = (not yamnet_on) or (y_shot >= 0.14) or (y_exp >= 0.20 and y_mus < 0.32 and y_sp < 0.35)
                if is_real_shot:
                    last_shot_t = t
                    norm = min(1.0, max(0.58, cr_val / max(0.08, crack_p99 * 1.15) + y_shot * 0.3))
                    cue = {
                        "start": t,
                        "end": t + 0.28,
                        "type": "gunshot",
                        "intensity": round(min(1.0, norm), 2),
                        "rgb": [255, 224, 156],
                        "haptic": "gunshot",
                    }
                    if abs(pan_val) >= 0.16:
                        cue["pan"] = round(max(-1.0, min(1.0, pan_val)), 2)
                    cues.append(cue)
                    continue

        # 5. Stereo L/R Sweep directional glow (strong distinct L/R sound separation)
        if fr_val > max(0.055, full_p75 * 1.35) and abs(pan_val) >= 0.42 and (t - last_sweep_t >= 2.2):
            last_sweep_t = t
            norm = min(1.0, max(0.45, abs(pan_val) * 1.1))
            cues.append({
                "start": t,
                "end": t + 0.65,
                "type": "stereo_sweep",
                "dir": "right" if pan_val > 0 else "left",
                "pan": round(max(-1.0, min(1.0, pan_val)), 2),
                "intensity": round(norm, 2),
                "rgb": [96, 200, 255] if pan_val < 0 else [255, 150, 96],
            })

    return cues, duration, yamnet_timeline


def detect_video_cues(rgb_path: str, time_offset: float = 0.0, video_fps: float = 2.0):
    if not os.path.exists(rgb_path) or np is None:
        return [], []
    w, h = 32, 18
    frame_bytes = w * h * 3
    file_size = os.path.getsize(rgb_path)
    n_frames = file_size // frame_bytes
    if n_frames < 3:
        return [], []

    raw = np.fromfile(rgb_path, dtype=np.uint8, count=n_frames * frame_bytes).reshape(n_frames, h, w, 3)
    crop = raw[:, 2 : h - 2, 2 : w - 2, :]
    means = crop.mean(axis=(1, 2))
    lumas = (0.2126 * means[:, 0] + 0.7152 * means[:, 1] + 0.0722 * means[:, 2]) / 255.0

    palette_timeline = []
    video_cues = []
    prev_rgb = None
    last_flash_t = -9.0
    last_scene_t = -9.0

    for i in range(n_frames):
        t = time_offset + (float(i) / max(0.5, video_fps))
        r, g, b = float(means[i, 0]), float(means[i, 1]), float(means[i, 2])
        luma = float(lumas[i])
        mx = max(r, g, b, 1.0)
        boost = min(1.65, 225.0 / mx) if mx > 24 else 1.0
        rgb = [
            int(min(255, max(0, round(r * boost)))),
            int(min(255, max(0, round(g * boost)))),
            int(min(255, max(0, round(b * boost)))),
        ]
        palette_timeline.append((t, rgb, luma))

        if i >= 1 and prev_rgb is not None:
            dluma = luma - float(lumas[i - 1])
            drgb = math.sqrt(
                ((r - prev_rgb[0]) / 255.0) ** 2
                + ((g - prev_rgb[1]) / 255.0) ** 2
                + ((b - prev_rgb[2]) / 255.0) ** 2
            )
            # True momentary flash MUST drop back down at the next distinct keyframe (within up to 8s, since -skip_frame nokey repeats keyframes every 2-8s)
            prev_luma = float(lumas[i - 1])
            next_distinct_luma = luma
            max_look = min(n_frames, i + int(round(video_fps * 8.0)) + 1)
            for j in range(i + 1, max_look):
                if abs(float(lumas[j]) - luma) >= 0.03:
                    next_distinct_luma = float(lumas[j])
                    break
            drop_after = luma - next_distinct_luma
            is_transient_spike = (
                dluma >= 0.28
                and luma >= 0.48
                and prev_luma <= 0.38
                and (drop_after >= 0.18 or (dluma >= 0.42 and luma >= 0.72))
            )

            if is_transient_spike and (t - last_flash_t >= 2.2):
                last_flash_t = t
                is_cold = (b >= r * 0.96 and luma >= 0.58 and (drop_after >= 0.22 or prev_luma <= 0.24))
                video_cues.append({
                    "start": t,
                    "end": t + (0.65 if is_cold else 0.42),
                    "type": "lightning" if is_cold else "flash",
                    "intensity": round(min(1.0, max(0.6, dluma * 1.9)), 2),
                    "rgb": [212, 236, 255] if is_cold else rgb,
                    "haptic": "lightning" if is_cold else "flash",
                    "bloom": True,
                })
            elif drgb >= 0.28 and (t - last_scene_t >= 5.0) and mx > 28:
                last_scene_t = t
                video_cues.append({
                    "start": t,
                    "end": t + 0.65,
                    "type": "scene",
                    "intensity": round(min(0.85, max(0.35, drgb * 1.4)), 2),
                    "rgb": rgb,
                })

        prev_rgb = (r, g, b)

    return video_cues, palette_timeline


def fuse_atmosphere_cues(clip_timeline: list, yamnet_timeline: list, time_offset: float, chunk_dur: float) -> list:
    """Fuse CLIP Vision scene labels + YAMNet audio atmosphere into smooth atmosphere & horror heartbeat cues."""
    atmo_cues = []
    yamnet_times = [y[0] for y in yamnet_timeline]
    last_mode = None
    last_emit_t = -99.0
    last_horror_hb_t = -99.0

    # Primary timeline: CLIP Vision frames; fallback: YAMNet 4s steps if CLIP unavailable
    sample_points = []
    if clip_timeline:
        for t, lbl, conf in clip_timeline:
            sample_points.append((t, lbl, conf))
    elif yamnet_timeline:
        for i in range(0, len(yamnet_timeline), 2):
            t, _ = yamnet_timeline[i]
            sample_points.append((t, "neutral", 0.3))

    for t, clip_lbl, clip_conf in sample_points:
        yscores = lookup_nearest_yamnet(yamnet_timeline, yamnet_times, t, max_dist=4.5)
        mode = clip_lbl
        conf = clip_conf

        # Audio reinforcement or override when sound is very clear
        if yscores.get("thunder", 0.0) >= 0.34:
            mode = "rain"
            conf = max(conf, 0.72)
        elif yscores.get("rain", 0.0) >= 0.34 and mode in ("neutral", "rain", "lightning"):
            mode = "rain"
            conf = max(conf, min(0.95, yscores["rain"] * 1.4))
        elif yscores.get("fire", 0.0) >= 0.32 and mode in ("neutral", "fire"):
            mode = "fire"
            conf = max(conf, min(0.95, yscores["fire"] * 1.4))
        elif yscores.get("ocean", 0.0) >= 0.35 and mode == "neutral":
            mode = "ocean"
            conf = max(conf, min(0.9, yscores["ocean"] * 1.3))
        elif mode == "horror" and yscores.get("music", 0.0) >= 0.42:
            mode = "neutral"
        elif yscores.get("wind", 0.0) >= 0.35 and mode == "snow":
            conf = min(1.0, conf + 0.15)
        elif yscores.get("wind", 0.0) >= 0.34 and mode == "neutral":
            mode = "wind"
            conf = max(conf, min(0.92, yscores["wind"] * 1.35))

        if mode == "lightning":
            mode = "rain"

        if mode != last_mode or (mode != "neutral" and (t - last_emit_t) >= 14.0):
            last_mode = mode
            last_emit_t = t
            span = 12.0 if mode != "neutral" else 4.0
            atmo_cues.append({
                "start": t,
                "end": min(time_offset + max(chunk_dur, 12.0), t + span),
                "type": "atmosphere",
                "mode": mode,
                "intensity": round(min(1.0, max(0.4, conf)), 2),
                "rgb": ATMO_COLORS.get(mode, ATMO_COLORS["neutral"]),
            })

        # Horror scene -> gentle tension heartbeat pulse only when really tense & dark
        if mode == "horror" and conf >= 0.62 and yscores.get("speech", 0.0) < 0.35 and (t - last_horror_hb_t >= 18.0):
            last_horror_hb_t = t
            atmo_cues.append({
                "start": t + 0.4,
                "end": t + 4.6,
                "type": "heartbeat",
                "intensity": round(min(0.85, max(0.5, conf)), 2),
                "rgb": [168, 20, 38],
                "haptic": "heartbeat",
            })

    return atmo_cues


def enrich_cues_with_palette(audio_cues, palette_timeline):
    if not palette_timeline:
        return audio_cues
    times = [p[0] for p in palette_timeline]
    for cue in audio_cues:
        if cue["type"] in ("lightning", "heartbeat", "jumpscare", "atmosphere"):
            continue
        idx = bisect.bisect_left(times, cue["start"])
        if idx >= len(palette_timeline):
            idx = len(palette_timeline) - 1
        elif idx > 0 and abs(times[idx - 1] - cue["start"]) < abs(times[idx] - cue["start"]):
            idx -= 1
        rgb = palette_timeline[idx][1]
        if sum(rgb) > 45:
            cue["rgb"] = rgb
    return audio_cues


def balance_cues_across_movie(cues, duration: float, max_total: int = 3000):
    if len(cues) <= max_total:
        cues.sort(key=lambda c: c["start"])
        return cues
    priority = {
        "jumpscare": 6,
        "lightning": 5,
        "explosion": 5,
        "heartbeat": 4,
        "atmosphere": 4,
        "flash": 3,
        "gunshot": 3,
        "stereo_sweep": 2,
        "bass": 2,
        "scene": 1,
    }
    bucket_sec = max(60.0, duration / 60.0) if duration > 60 else 60.0
    buckets = {}
    for c in cues:
        b = int(c["start"] // bucket_sec)
        buckets.setdefault(b, []).append(c)
    per_bucket = max(16, max_total // max(1, len(buckets)))
    kept = []
    for b in sorted(buckets.keys()):
        arr = buckets[b]
        arr.sort(key=lambda c: (priority.get(c["type"], 0), c.get("intensity", 0)), reverse=True)
        kept.extend(arr[:per_bucket])
    kept.sort(key=lambda c: c["start"])
    return kept[:max_total]


def write_webvtt(cues, out_path: str, duration: float, is_final: bool = True, model_names: list = None, coverage: str = ""):
    balanced = balance_cues_across_movie(list(cues), duration, max_total=3000)
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    tmp_path = f"{out_path}.{os.getpid()}.tmp"
    tag = "v4.2" if is_final else "v4.2-partial"
    models_str = ",".join(model_names or []) or "dsp"
    cov_str = f" coverage={coverage}" if coverage else ""
    with open(tmp_path, "w", encoding="utf-8") as f:
        f.write("WEBVTT\n")
        f.write(f"NOTE oulo-fx {tag} models={models_str} cues={len(balanced)}{cov_str} duration={round(duration, 1)}\n\n")
        for c in balanced:
            st = fmt_vtt_time(c["start"])
            en = fmt_vtt_time(max(c["start"] + 0.18, c["end"]))
            payload = {
                "type": c["type"],
                "intensity": c["intensity"],
                "rgb": c.get("rgb", [255, 128, 40]),
            }
            for opt_key in ("haptic", "pan", "dir", "mode", "shockwave", "bloom"):
                if opt_key in c and c[opt_key] is not None and c[opt_key] is not False:
                    payload[opt_key] = c[opt_key]
            f.write(f"{st} --> {en}\n")
            f.write(json.dumps(payload, separators=(",", ":")) + "\n\n")
    os.replace(tmp_path, out_path)
    return len(balanced)


def run_chunk_worker(
    chunk_idx: int,
    start_sec: float,
    chunk_len: float,
    url: str,
    referer: str,
    ua: str,
    tmp_dir: str,
    progress_map: dict,
    progress_cb,
    ai_models: AIModels,
    clip_fps: float,
    timeout_sec: int = 140,
    origin: str = "",
):
    """Extract & analyze a single time slice of the movie in parallel."""
    pcm_path = os.path.join(tmp_dir, f"c{chunk_idx}.pcm")
    rgb_path = os.path.join(tmp_dir, f"c{chunk_idx}.rgb")
    clip_path = os.path.join(tmp_dir, f"c{chunk_idx}.clip")
    is_http = url.startswith("http://") or url.startswith("https://")
    video_fps = 2.0
    max_rgb_frames = max(4, int(math.ceil(chunk_len * video_fps)) + 2)
    max_clip_frames = max(2, int(math.ceil(chunk_len * clip_fps)) + 2)

    def run_ffmpeg_once(force_hls: bool = False):
        cmd = ["ffmpeg", "-y", "-nostdin", "-loglevel", "error"]
        if is_http:
            cmd += [
                "-reconnect", "1",
                "-reconnect_streamed", "1",
                "-reconnect_delay_max", "2",
                "-rw_timeout", "18000000",
            ]
            cmd += build_http_header_args(url, referer, ua, origin)
            if force_hls:
                cmd += ["-f", "hls", "-allowed_extensions", "ALL"]
            elif is_hls_url(url):
                cmd += ["-allowed_extensions", "ALL"]

        if start_sec > 0.05:
            cmd += ["-ss", f"{start_sec:.2f}"]
        cmd += [
            "-skip_frame", "nokey",
            "-i", url,
            "-progress", "pipe:1",
            "-map", "0:a:0?", "-t", f"{chunk_len:.2f}", "-ac", "2", "-ar", "16000", "-f", "s16le", pcm_path,
            "-map", "0:v:0?", "-t", f"{chunk_len:.2f}", "-frames:v", str(max_rgb_frames), "-threads", "1", "-vf", f"fps={video_fps:.1f},scale=32:18:flags=fast_bilinear", "-pix_fmt", "rgb24", "-f", "rawvideo", rgb_path,
        ]
        if ai_models and ai_models.clip_ready:
            cmd += [
                "-map", "0:v:0?", "-t", f"{chunk_len:.2f}", "-frames:v", str(max_clip_frames), "-threads", "1", "-vf", f"fps={clip_fps:.4f},scale=224:224:flags=fast_bilinear", "-pix_fmt", "rgb24", "-f", "rawvideo", clip_path,
            ]

        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1)
        stderr_chunks = []

        def _drain_stderr():
            try:
                for sline in proc.stderr:
                    if len(stderr_chunks) < 20:
                        stderr_chunks.append(sline.strip())
            except Exception:
                pass

        err_thread = threading.Thread(target=_drain_stderr, daemon=True)
        err_thread.start()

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
            err_thread.join(timeout=1.5)
            if proc.stderr:
                proc.stderr.close()

        err_str = " | ".join(x for x in stderr_chunks if x)[:360]
        return local_sec, err_str

    local_sec, ffmpeg_err = run_ffmpeg_once(force_hls=False)
    pcm_sz = os.path.getsize(pcm_path) if os.path.exists(pcm_path) else 0
    rgb_sz = os.path.getsize(rgb_path) if os.path.exists(rgb_path) else 0
    if pcm_sz == 0 and rgb_sz == 0 and is_http and ("allowed_extensions" in ffmpeg_err or "m3u8" in ffmpeg_err.lower()):
        local_sec, ffmpeg_err = run_ffmpeg_once(force_hls=True)
        pcm_sz = os.path.getsize(pcm_path) if os.path.exists(pcm_path) else 0
        rgb_sz = os.path.getsize(rgb_path) if os.path.exists(rgb_path) else 0

    audio_cues, audio_dur, yamnet_timeline = detect_audio_and_ai_cues(pcm_path, time_offset=start_sec, ai_models=ai_models)
    video_cues, palette = detect_video_cues(rgb_path, time_offset=start_sec, video_fps=video_fps)
    clip_timeline = ai_models.run_clip_on_rgb224(clip_path, start_sec, clip_fps) if (ai_models and ai_models.clip_ready) else []
    atmo_cues = fuse_atmosphere_cues(clip_timeline, yamnet_timeline, start_sec, max(audio_dur, local_sec, chunk_len))
    enrich_cues_with_palette(audio_cues, palette)
    chunk_ok = (pcm_sz > 16000) or (rgb_sz > 32 * 18 * 3 * 2) or (audio_dur > 0.5)

    # Free chunk temp files immediately
    for p in (pcm_path, rgb_path, clip_path):
        try:
            if os.path.exists(p):
                os.unlink(p)
        except Exception:
            pass

    progress_map[chunk_idx] = max(chunk_len, audio_dur)
    return {
        "chunkIdx": chunk_idx,
        "ok": chunk_ok,
        "err": ffmpeg_err,
        "cues": audio_cues + video_cues + atmo_cues,
        "audioCues": len(audio_cues),
        "videoCues": len(video_cues),
        "aiCues": len(atmo_cues),
        "dur": max(audio_dur, local_sec),
    }


def _copy_file_slice(src_path: str, dst_path: str, byte_start: int, byte_end: int) -> int:
    if not os.path.exists(src_path) or byte_end <= byte_start:
        return 0
    total_sz = os.path.getsize(src_path)
    s = max(0, min(byte_start, total_sz))
    e = max(s, min(byte_end, total_sz))
    n = e - s
    if n <= 0:
        return 0
    with open(src_path, "rb") as fin, open(dst_path, "wb") as fout:
        fin.seek(s)
        rem = n
        while rem > 0:
            buf = fin.read(min(1048576, rem))
            if not buf:
                break
            fout.write(buf)
            rem -= len(buf)
    return n - rem


def resolve_minimal_hls_inputs(url: str, referer: str = "", ua: str = "", origin: str = ""):
    """
    If `url` is an HLS master playlist with multiple resolutions (1080p/720p/480p),
    10+ audio tracks, and 18+ subtitle tracks, passing the raw master playlist to ffmpeg
    causes ffmpeg to download ALL variants/tracks simultaneously (often 15-30x extra traffic!).
    This picks ONLY the single lowest-bandwidth video playlist + 1 default audio playlist.
    Returns (video_url, separate_audio_url_or_empty).
    """
    if not (url.startswith("http://") or url.startswith("https://")) or not is_hls_url(url):
        return url, ""
    try:
        hdrs = {}
        if ua:
            hdrs["User-Agent"] = ua
        if referer:
            hdrs["Referer"] = referer
        if origin:
            hdrs["Origin"] = origin
        req = urllib.request.Request(url, headers=hdrs)
        with urllib.request.urlopen(req, timeout=10) as resp:
            final_url = resp.geturl() or url
            body = resp.read(512 * 1024).decode("utf-8", "ignore")
        if "#EXT-X-STREAM-INF" not in body:
            return final_url, ""

        lines = [ln.strip() for ln in body.splitlines() if ln.strip()]
        # Collect audio renditions by GROUP-ID
        audio_groups = {}
        for ln in lines:
            if not ln.startswith("#EXT-X-MEDIA:") or "TYPE=AUDIO" not in ln:
                continue
            gid_m = re.search(r'GROUP-ID="([^"]+)"', ln)
            uri_m = re.search(r'URI="([^"]+)"', ln)
            if not gid_m or not uri_m:
                continue
            gid = gid_m.group(1)
            abs_uri = urllib.parse.urljoin(final_url, uri_m.group(1))
            is_def = "DEFAULT=YES" in ln.upper()
            audio_groups.setdefault(gid, []).append((is_def, abs_uri))

        # Collect video variants and pick lowest BANDWIDTH (we downscale to 32x18 and 224x224 anyway!)
        variants = []
        i = 0
        while i < len(lines):
            ln = lines[i]
            if ln.startswith("#EXT-X-STREAM-INF:"):
                bw_m = re.search(r'BANDWIDTH=(\d+)', ln)
                bw = int(bw_m.group(1)) if bw_m else 9_999_999
                aud_m = re.search(r'AUDIO="([^"]+)"', ln)
                aud_gid = aud_m.group(1) if aud_m else ""
                j = i + 1
                while j < len(lines) and lines[j].startswith("#"):
                    j += 1
                if j < len(lines):
                    v_uri = urllib.parse.urljoin(final_url, lines[j])
                    variants.append((bw, v_uri, aud_gid))
                i = j + 1
            else:
                i += 1

        if not variants:
            return final_url, ""
        variants.sort(key=lambda x: x[0])
        _, best_video_url, best_aud_gid = variants[0]

        best_audio_url = ""
        if best_aud_gid and best_aud_gid in audio_groups:
            group_list = audio_groups[best_aud_gid]
            def_items = [u for is_def, u in group_list if is_def]
            best_audio_url = def_items[0] if def_items else group_list[0][1]

        return best_video_url, best_audio_url
    except Exception:
        return url, ""


def run_single_connection_stream(
    url: str,
    referer: str,
    ua: str,
    origin: str,
    max_duration: int,
    total_sec: float,
    tmp_dir: str,
    out_path: str,
    ai_models: AIModels,
    clip_fps: float,
    t_start: float,
):
    """
    Stream the entire movie through ONE minimal FFmpeg connection (immune to CDN
    anti-leech multi-connection bans) using ONLY the lowest-bitrate video variant +
    1 default audio track (skipping redundant 1080p/720p/10x-audio/18x-sub tracks),
    while incrementally analyzing an instant 90s first window + 240s windows so live
    progressive .vtt effects appear in seconds.
    """
    video_url, audio_url = resolve_minimal_hls_inputs(url, referer, ua, origin)
    is_http = video_url.startswith("http://") or video_url.startswith("https://")
    video_fps = 2.0
    pcm_bps = 16000 * 2 * 2  # s16le stereo 16kHz = 64000 B/s
    rgb_bpf = 32 * 18 * 3     # 1728 B/frame
    clip_bpf = 224 * 224 * 3  # 150528 B/frame
    first_slice_sec = 90.0    # fast first cues within seconds!
    slice_sec = 240.0         # incremental 4-minute analysis windows afterwards
    model_names = ai_models.active_names()

    all_cues = []
    total_audio_cues = 0
    total_video_cues = 0
    total_ai_cues = 0
    covered_sec = 0.0
    last_err = ""
    seg_idx = 0

    def analyze_segment_window(pcm_p, rgb_p, clip_p, seg_offset: float, win_start: float, win_end: float, is_tail: bool):
        nonlocal total_audio_cues, total_video_cues, total_ai_cues
        if win_end - win_start < 0.5:
            return False
        s_pcm = os.path.join(tmp_dir, "sl.pcm")
        s_rgb = os.path.join(tmp_dir, "sl.rgb")
        s_clip = os.path.join(tmp_dir, "sl.clip")

        pcm_s = int(round(win_start * pcm_bps))
        pcm_e = os.path.getsize(pcm_p) if (is_tail and os.path.exists(pcm_p)) else int(round(win_end * pcm_bps))
        pcm_s = (pcm_s // 4) * 4
        pcm_e = (pcm_e // 4) * 4
        _copy_file_slice(pcm_p, s_pcm, pcm_s, pcm_e)

        rgb_f0 = int(round(win_start * video_fps))
        rgb_f1 = (os.path.getsize(rgb_p) // rgb_bpf) if (is_tail and os.path.exists(rgb_p)) else int(round(win_end * video_fps))
        _copy_file_slice(rgb_p, s_rgb, rgb_f0 * rgb_bpf, rgb_f1 * rgb_bpf)

        if ai_models and ai_models.clip_ready and os.path.exists(clip_p):
            cf0 = int(round(win_start * clip_fps))
            cf1 = (os.path.getsize(clip_p) // clip_bpf) if is_tail else int(round(win_end * clip_fps))
            _copy_file_slice(clip_p, s_clip, cf0 * clip_bpf, cf1 * clip_bpf)
        elif os.path.exists(s_clip):
            try:
                os.unlink(s_clip)
            except Exception:
                pass

        abs_offset = seg_offset + win_start
        audio_cues, audio_dur, yamnet_timeline = detect_audio_and_ai_cues(s_pcm, time_offset=abs_offset, ai_models=ai_models)
        video_cues, palette = detect_video_cues(s_rgb, time_offset=abs_offset, video_fps=video_fps)
        clip_timeline = ai_models.run_clip_on_rgb224(s_clip, abs_offset, clip_fps) if (ai_models and ai_models.clip_ready and os.path.exists(s_clip)) else []
        atmo_cues = fuse_atmosphere_cues(clip_timeline, yamnet_timeline, abs_offset, max(audio_dur, win_end - win_start))
        enrich_cues_with_palette(audio_cues, palette)

        for p in (s_pcm, s_rgb, s_clip):
            try:
                if os.path.exists(p):
                    os.unlink(p)
            except Exception:
                pass

        new_cues = audio_cues + video_cues + atmo_cues
        all_cues.extend(new_cues)
        total_audio_cues += len(audio_cues)
        total_video_cues += len(video_cues)
        total_ai_cues += len(atmo_cues)
        return True

    def stream_from_offset(start_sec: float, force_hls: bool = False):
        nonlocal seg_idx, covered_sec, last_err
        seg_idx += 1
        pcm_p = os.path.join(tmp_dir, f"seg{seg_idx}.pcm")
        rgb_p = os.path.join(tmp_dir, f"seg{seg_idx}.rgb")
        clip_p = os.path.join(tmp_dir, f"seg{seg_idx}.clip")
        rem_dur = max(10.0, (total_sec - start_sec + 15.0) if total_sec > 10.0 else float(max_duration))

        cmd = ["ffmpeg", "-y", "-nostdin", "-loglevel", "error"]
        http_input_opts = []
        if is_http:
            http_input_opts += [
                "-reconnect", "1",
                "-reconnect_streamed", "1",
                "-reconnect_on_network_error", "1",
                "-reconnect_on_http_error", "4xx,5xx",
                "-reconnect_delay_max", "3",
                "-multiple_requests", "1",
                "-rw_timeout", "20000000",
            ]
            http_input_opts += build_http_header_args(video_url, referer, ua, origin)
            if force_hls:
                http_input_opts += ["-f", "hls", "-allowed_extensions", "ALL"]
            elif is_hls_url(video_url):
                http_input_opts += ["-allowed_extensions", "ALL"]

        # Input 0: minimal video stream (keyframes only)
        cmd += list(http_input_opts)
        if start_sec > 0.5:
            cmd += ["-ss", f"{start_sec:.2f}"]
        cmd += ["-skip_frame", "nokey", "-i", video_url]

        audio_map = "0:a:0?"
        if audio_url:
            # Input 1: single default audio track (avoids downloading 10-30 extra audio tracks!)
            cmd += list(http_input_opts)
            if start_sec > 0.5:
                cmd += ["-ss", f"{start_sec:.2f}"]
            cmd += ["-i", audio_url]
            audio_map = "1:a:0?"

        cmd += [
            "-progress", "pipe:1",
            "-map", audio_map, "-t", f"{rem_dur:.2f}", "-ac", "2", "-ar", "16000", "-f", "s16le", pcm_p,
            "-map", "0:v:0?", "-t", f"{rem_dur:.2f}", "-threads", "2", "-vf", f"fps={video_fps:.1f},scale=32:18:flags=fast_bilinear", "-pix_fmt", "rgb24", "-f", "rawvideo", rgb_p,
        ]
        if ai_models and ai_models.clip_ready:
            cmd += [
                "-map", "0:v:0?", "-t", f"{rem_dur:.2f}", "-threads", "2", "-vf", f"fps={clip_fps:.4f},scale=224:224:flags=fast_bilinear", "-pix_fmt", "rgb24", "-f", "rawvideo", clip_p,
            ]

        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1)
        stderr_chunks = []

        def _drain_stderr():
            try:
                for sline in proc.stderr:
                    if len(stderr_chunks) < 20:
                        stderr_chunks.append(sline.strip())
            except Exception:
                pass

        err_thread = threading.Thread(target=_drain_stderr, daemon=True)
        err_thread.start()

        analyzed_local = 0.0
        local_sec = 0.0
        last_ping = 0.0

        try:
            for line in proc.stdout:
                if time.monotonic() - t_start > 360.0:
                    proc.kill()
                    break
                line = line.strip()
                if line.startswith("out_time_us="):
                    try:
                        us = int(line.split("=", 1)[1])
                        if us > 0:
                            local_sec = us / 1_000_000.0
                    except ValueError:
                        pass
                elif line.startswith("progress="):
                    now = time.monotonic()
                    if now - last_ping >= 0.8 or line == "progress=end":
                        last_ping = now
                        # Check if a fresh slice is completely buffered on disk (fast 90s first slice, then 240s)
                        pcm_avail = (os.path.getsize(pcm_p) / float(pcm_bps)) if os.path.exists(pcm_p) else 0.0
                        rgb_avail = (os.path.getsize(rgb_p) / float(rgb_bpf * video_fps)) if os.path.exists(rgb_p) else 0.0
                        safe_avail = min(pcm_avail, rgb_avail) if (pcm_avail > 0 and rgb_avail > 0) else max(pcm_avail, rgb_avail)
                        cur_win = first_slice_sec if (analyzed_local < 1.0 and start_sec < 1.0) else slice_sec
                        while safe_avail - analyzed_local >= cur_win + 4.0:
                            win_end = analyzed_local + cur_win
                            analyze_segment_window(pcm_p, rgb_p, clip_p, start_sec, analyzed_local, win_end, is_tail=False)
                            analyzed_local = win_end
                            cur_win = slice_sec
                            if all_cues:
                                est_dur = max(total_sec, start_sec + safe_avail)
                                cur_c = write_webvtt(all_cues, out_path, est_dur, is_final=False, model_names=model_names)
                                pct_p = int(min(95, max(5, round(((start_sec + analyzed_local) / max(1.0, est_dur)) * 95.0))))
                                emit_progress(pct_p, start_sec + analyzed_local, est_dur, "scanning", cur_c, True)

                        cur_abs = start_sec + max(local_sec, safe_avail)
                        est_dur = max(total_sec, cur_abs)
                        if total_sec > 1.0:
                            pct = int(min(96, max(3, round((cur_abs / total_sec) * 96.0))))
                        else:
                            pct = int(min(88, max(5, round(5 + 83 * (1 - math.exp(-cur_abs / 1800.0))))))
                        emit_progress(pct, min(cur_abs, est_dur), est_dur, "scanning", len(all_cues), len(all_cues) > 0)
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
        finally:
            if proc.stdout:
                proc.stdout.close()
            err_thread.join(timeout=1.5)
            if proc.stderr:
                proc.stderr.close()

        err_str = " | ".join(x for x in stderr_chunks if x)[:360]
        if err_str:
            last_err = err_str

        pcm_avail = (os.path.getsize(pcm_p) / float(pcm_bps)) if os.path.exists(pcm_p) else 0.0
        rgb_avail = (os.path.getsize(rgb_p) / float(rgb_bpf * video_fps)) if os.path.exists(rgb_p) else 0.0
        seg_dur = max(pcm_avail, rgb_avail, local_sec)

        # Analyze remaining buffered slices + final tail of this segment
        while seg_dur - analyzed_local > slice_sec + 60.0:
            win_end = analyzed_local + slice_sec
            analyze_segment_window(pcm_p, rgb_p, clip_p, start_sec, analyzed_local, win_end, is_tail=False)
            analyzed_local = win_end
        if seg_dur - analyzed_local >= 1.0:
            analyze_segment_window(pcm_p, rgb_p, clip_p, start_sec, analyzed_local, seg_dur, is_tail=True)

        for p in (pcm_p, rgb_p, clip_p):
            try:
                if os.path.exists(p):
                    os.unlink(p)
            except Exception:
                pass

        if seg_dur > 1.0:
            covered_sec = max(covered_sec, start_sec + seg_dur)
            if all_cues:
                est_dur = max(total_sec, covered_sec)
                cur_c = write_webvtt(all_cues, out_path, est_dur, is_final=False, model_names=model_names)
                pct_p = int(min(97, max(5, round((covered_sec / max(1.0, est_dur)) * 97.0))))
                emit_progress(pct_p, covered_sec, est_dur, "scanning", cur_c, True)
        return seg_dur, err_str

    # First pass from 00:00 over ONE single connection
    seg_dur, err_str = stream_from_offset(0.0, force_hls=False)
    if seg_dur < 1.0 and is_http and ("allowed_extensions" in err_str or "m3u8" in err_str.lower()):
        seg_dur, err_str = stream_from_offset(0.0, force_hls=True)

    # If the CDN dropped the long connection partway through, seamlessly resume up to 2 times
    resumes = 0
    while (
        total_sec > 120.0
        and covered_sec > 5.0
        and covered_sec < total_sec - 75.0
        and resumes < 2
        and (time.monotonic() - t_start) < 310.0
    ):
        resumes += 1
        time.sleep(2.0)
        got, _ = stream_from_offset(covered_sec, force_hls=False)
        if got < 5.0:
            break

    final_dur = max(total_sec, covered_sec)
    cov_ratio = (covered_sec / total_sec) if total_sec > 30.0 else (1.0 if covered_sec > 1.0 else 0.0)
    return {
        "ok": covered_sec > 1.0 and cov_ratio >= 0.55,
        "coveredSec": round(covered_sec, 1),
        "duration": round(final_dur, 1),
        "covRatio": round(cov_ratio, 3),
        "cues": all_cues,
        "audioCues": total_audio_cues,
        "videoCues": total_video_cues,
        "aiCues": total_ai_cues,
        "err": last_err,
    }


def _parse_vod_ts_media_playlist(playlist_url: str, hdrs: dict):
    """
    Fetch an HLS media playlist and return [(abs_url, dur_sec), ...] if it is a plain
    unencrypted MPEG-TS VOD playlist suitable for parallel segment prefetching.
    Returns None if encrypted (#EXT-X-KEY), fMP4 (#EXT-X-MAP), byte-range, or unreadable.
    """
    try:
        req = urllib.request.Request(playlist_url, headers=hdrs)
        with urllib.request.urlopen(req, timeout=10) as resp:
            final_url = resp.geturl() or playlist_url
            body = resp.read(2 * 1024 * 1024).decode("utf-8", "ignore")
        if "#EXTINF:" not in body:
            return None
        if "#EXT-X-KEY" in body or "#EXT-X-MAP" in body or "#EXT-X-BYTERANGE" in body:
            return None
        segs = []
        cur_dur = 0.0
        for raw_ln in body.splitlines():
            ln = raw_ln.strip()
            if not ln:
                continue
            if ln.startswith("#EXTINF:"):
                try:
                    cur_dur = float(ln.split(":", 1)[1].split(",", 1)[0].strip())
                except ValueError:
                    cur_dur = 6.0
            elif not ln.startswith("#"):
                segs.append((urllib.parse.urljoin(final_url, ln), cur_dur if cur_dur > 0 else 6.0))
                cur_dur = 0.0
        return segs if len(segs) >= 3 else None
    except Exception:
        return None


def _download_segment_bytes(seg_url: str, hdrs: dict) -> bytes:
    for attempt in range(2):
        try:
            req = urllib.request.Request(seg_url, headers=hdrs)
            with urllib.request.urlopen(req, timeout=12) as resp:
                data = resp.read()
                if data:
                    return data
        except Exception:
            if attempt == 0:
                time.sleep(0.15)
    return b""


def run_parallel_hls_stream(
    url: str,
    referer: str,
    ua: str,
    origin: str,
    max_duration: int,
    total_sec: float,
    tmp_dir: str,
    out_path: str,
    ai_models: AIModels,
    clip_fps: float,
    t_start: float,
):
    """
    High-speed parallel HLS analyzer: picks ONLY the lowest-bitrate video playlist + 1 default
    audio playlist, prefetches MPEG-TS segments with 16 concurrent HTTP workers in pipelined
    batches (fast 60s first batch -> live cues in ~4s, then 180s batches), and decodes locally
    at 500x realtime via ffmpeg. Returns None to fall back to single-connection mode if unsupported.
    """
    if not (url.startswith("http://") or url.startswith("https://")) or not is_hls_url(url):
        return None

    hdrs = {}
    if ua:
        hdrs["User-Agent"] = ua
    if referer:
        hdrs["Referer"] = referer
    if origin:
        hdrs["Origin"] = origin

    video_url, audio_url = resolve_minimal_hls_inputs(url, referer, ua, origin)
    v_segs = _parse_vod_ts_media_playlist(video_url, hdrs)
    if not v_segs:
        return None
    a_segs = _parse_vod_ts_media_playlist(audio_url, hdrs) if audio_url else None
    if audio_url and not a_segs:
        return None

    # Enforce max_duration cap on segment list
    def _cap_segs(segs):
        out = []
        acc = 0.0
        for u, d in segs:
            if acc >= max_duration:
                break
            out.append((u, d))
            acc += d
        return out, acc

    v_segs, v_total = _cap_segs(v_segs)
    if a_segs is not None:
        a_segs, a_total = _cap_segs(a_segs)
        est_total = max(total_sec, v_total, a_total)
    else:
        est_total = max(total_sec, v_total)

    if est_total <= 1.0:
        return None

    # Build time-aligned batches: fast 60s opening batch, then 180s batches
    batches = []
    v_idx = 0
    a_idx = 0
    t_cursor = 0.0
    while v_idx < len(v_segs) or (a_segs is not None and a_idx < len(a_segs)):
        target_dur = 60.0 if len(batches) == 0 else 180.0
        b_v = []
        b_v_dur = 0.0
        while v_idx < len(v_segs) and (b_v_dur < target_dur or not b_v):
            b_v.append(v_segs[v_idx])
            b_v_dur += v_segs[v_idx][1]
            v_idx += 1
        b_a = []
        b_a_dur = 0.0
        if a_segs is not None:
            while a_idx < len(a_segs) and (b_a_dur < max(target_dur, b_v_dur - 1.0) or not b_a):
                b_a.append(a_segs[a_idx])
                b_a_dur += a_segs[a_idx][1]
                a_idx += 1
        b_dur = max(b_v_dur, b_a_dur)
        if b_dur <= 0.1:
            break
        batches.append((t_cursor, b_dur, b_v, b_a))
        t_cursor += b_dur

    if not batches:
        return None

    video_fps = 2.0
    model_names = ai_models.active_names()
    all_cues = []
    total_audio_cues = 0
    total_video_cues = 0
    total_ai_cues = 0
    covered_sec = 0.0
    ok_batches = 0

    dl_pool = concurrent.futures.ThreadPoolExecutor(max_workers=16)

    def _prefetch_batch(batch_idx: int):
        _, _, b_v, b_a = batches[batch_idx]
        v_futs = [dl_pool.submit(_download_segment_bytes, u, hdrs) for u, _ in b_v]
        a_futs = [dl_pool.submit(_download_segment_bytes, u, hdrs) for u, _ in b_a]
        return v_futs, a_futs

    try:
        # Kick off Batch 0 immediately (and keep 1 batch prefetched ahead for full pipeline overlap!)
        next_pref = _prefetch_batch(0)
        for bi, (b_offset, b_dur, b_v, b_a) in enumerate(batches):
            if time.monotonic() - t_start > 320.0:
                break
            v_futs, a_futs = next_pref
            next_pref = _prefetch_batch(bi + 1) if (bi + 1 < len(batches)) else None

            v_ts_path = os.path.join(tmp_dir, f"bv_{bi}.ts")
            a_ts_path = os.path.join(tmp_dir, f"ba_{bi}.ts")
            pcm_p = os.path.join(tmp_dir, f"bp_{bi}.pcm")
            rgb_p = os.path.join(tmp_dir, f"br_{bi}.rgb")
            clip_p = os.path.join(tmp_dir, f"bc_{bi}.clip")

            v_bytes = 0
            with open(v_ts_path, "wb") as vf:
                for fut in v_futs:
                    chunk = fut.result()
                    if chunk:
                        vf.write(chunk)
                        v_bytes += len(chunk)

            a_bytes = 0
            if a_futs:
                with open(a_ts_path, "wb") as af:
                    for fut in a_futs:
                        chunk = fut.result()
                        if chunk:
                            af.write(chunk)
                            a_bytes += len(chunk)

            if v_bytes == 0 and a_bytes == 0:
                for p in (v_ts_path, a_ts_path):
                    try:
                        if os.path.exists(p):
                            os.unlink(p)
                    except Exception:
                        pass
                continue

            # Decode local concatenated .ts files at 500x realtime!
            cmd = ["ffmpeg", "-y", "-nostdin", "-loglevel", "error"]
            if v_bytes > 0:
                cmd += ["-skip_frame", "nokey", "-i", v_ts_path]
            if a_futs and a_bytes > 0:
                cmd += ["-i", a_ts_path]

            audio_map = "1:a:0?" if (v_bytes > 0 and a_futs and a_bytes > 0) else "0:a:0?"
            cmd += ["-map", audio_map, "-ac", "2", "-ar", "16000", "-f", "s16le", pcm_p]
            if v_bytes > 0:
                cmd += [
                    "-map", "0:v:0?", "-threads", "2",
                    "-vf", f"fps={video_fps:.1f},scale=32:18:flags=fast_bilinear",
                    "-pix_fmt", "rgb24", "-f", "rawvideo", rgb_p,
                ]
                if ai_models and ai_models.clip_ready:
                    cmd += [
                        "-map", "0:v:0?", "-threads", "2",
                        "-vf", f"fps={clip_fps:.4f},scale=224:224:flags=fast_bilinear",
                        "-pix_fmt", "rgb24", "-f", "rawvideo", clip_p,
                    ]

            try:
                subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=45)
            except Exception:
                pass

            audio_cues, audio_dur, yamnet_timeline = detect_audio_and_ai_cues(pcm_p, time_offset=b_offset, ai_models=ai_models)
            video_cues, palette = detect_video_cues(rgb_p, time_offset=b_offset, video_fps=video_fps)
            clip_timeline = (
                ai_models.run_clip_on_rgb224(clip_p, b_offset, clip_fps)
                if (ai_models and ai_models.clip_ready and os.path.exists(clip_p))
                else []
            )
            atmo_cues = fuse_atmosphere_cues(clip_timeline, yamnet_timeline, b_offset, max(audio_dur, b_dur))
            enrich_cues_with_palette(audio_cues, palette)

            for p in (v_ts_path, a_ts_path, pcm_p, rgb_p, clip_p):
                try:
                    if os.path.exists(p):
                        os.unlink(p)
                except Exception:
                    pass

            all_cues.extend(audio_cues + video_cues + atmo_cues)
            total_audio_cues += len(audio_cues)
            total_video_cues += len(video_cues)
            total_ai_cues += len(atmo_cues)
            ok_batches += 1
            covered_sec = max(covered_sec, b_offset + b_dur)

            if all_cues:
                cur_c = write_webvtt(all_cues, out_path, est_total, is_final=False, model_names=model_names)
                pct = int(min(97, max(4, round((covered_sec / max(1.0, est_total)) * 97.0))))
                emit_progress(pct, min(covered_sec, est_total), est_total, "scanning", cur_c, True)
            else:
                pct = int(min(95, max(3, round((covered_sec / max(1.0, est_total)) * 95.0))))
                emit_progress(pct, min(covered_sec, est_total), est_total, "scanning", 0, False)
    finally:
        dl_pool.shutdown(wait=False, cancel_futures=True)

    if ok_batches == 0:
        return None

    final_dur = max(est_total, covered_sec)
    cov_ratio = (covered_sec / final_dur) if final_dur > 30.0 else 1.0
    return {
        "ok": covered_sec > 1.0 and cov_ratio >= 0.55,
        "coveredSec": round(covered_sec, 1),
        "duration": round(final_dur, 1),
        "covRatio": round(cov_ratio, 3),
        "cues": all_cues,
        "audioCues": total_audio_cues,
        "videoCues": total_video_cues,
        "aiCues": total_ai_cues,
        "mode": "parallel_hls_16",
        "err": "",
    }


def main():
    parser = argparse.ArgumentParser(description="oulo 4D FX AI Analyzer v4.2 (YAMNet + CLIP Vision) -> WebVTT")
    parser.add_argument("--url", required=True, help="Media URL or local path")
    parser.add_argument("--fallback-url", default="", help="Optional fallback stream URL (e.g. currently playing quality)")
    parser.add_argument("--out", required=True, help="Output .vtt file path")
    parser.add_argument("--referer", default="", help="Optional HTTP Referer")
    parser.add_argument("--origin", default="", help="Optional HTTP Origin")
    parser.add_argument("--ua", default="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
    parser.add_argument("--duration", type=float, default=0.0, help="Known media duration hint in seconds")
    parser.add_argument("--max-duration", type=int, default=14400)
    parser.add_argument("--workers", type=int, default=1, help="Worker count (single-stream mode uses 1)")
    parser.add_argument("--models-dir", default="", help="Path to models/ directory")
    args = parser.parse_args()

    if not shutil.which("ffmpeg"):
        print(json.dumps({"ok": False, "error": "ffmpeg_not_found"}))
        sys.exit(2)

    t_start = time.monotonic()
    models_dir = args.models_dir or os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "models")
    ai_models = AIModels(models_dir)
    model_names = ai_models.active_names()

    total_sec = float(args.duration or 0.0)
    if total_sec <= 1.0:
        total_sec = probe_duration_sec(args.url, args.referer, args.ua, args.origin)
    if total_sec > args.max_duration:
        total_sec = float(args.max_duration)

    # Adaptive CLIP Vision sampling rate: target <=160 frames per movie (~12s CPU on 1-vCPU ARM64)
    if total_sec <= 60.0:
        clip_fps = 0.5
    elif total_sec <= 600.0:
        clip_fps = 0.16
    elif total_sec <= 2400.0:
        clip_fps = 0.07
    else:
        clip_fps = max(0.015, min(0.06, 160.0 / max(1.0, total_sec)))

    # Opportunistic cleanup of orphaned /tmp/oulo_fx_* dirs older than 20 minutes
    try:
        tmp_root = tempfile.gettempdir()
        now_ts = time.time()
        for entry in os.listdir(tmp_root):
            if entry.startswith("oulo_fx_"):
                full_p = os.path.join(tmp_root, entry)
                if os.path.isdir(full_p) and (now_ts - os.path.getmtime(full_p)) > 1200:
                    shutil.rmtree(full_p, ignore_errors=True)
    except Exception:
        pass

    tmp_dir = tempfile.mkdtemp(prefix="oulo_fx_")
    emit_progress(2, 0.0, total_sec, "scanning", 0, False)

    try:
        res = run_parallel_hls_stream(
            args.url, args.referer, args.ua, args.origin,
            args.max_duration, total_sec, tmp_dir, args.out,
            ai_models, clip_fps, t_start,
        )
        if res is None:
            res = run_single_connection_stream(
                args.url, args.referer, args.ua, args.origin,
                args.max_duration, total_sec, tmp_dir, args.out,
                ai_models, clip_fps, t_start,
            )
        if not res["ok"] and args.fallback_url and args.fallback_url != args.url and (time.monotonic() - t_start) < 200.0:
            fb_res = run_parallel_hls_stream(
                args.fallback_url, args.referer, args.ua, args.origin,
                args.max_duration, total_sec, tmp_dir, args.out,
                ai_models, clip_fps, t_start,
            )
            if fb_res is None:
                fb_res = run_single_connection_stream(
                    args.fallback_url, args.referer, args.ua, args.origin,
                    args.max_duration, total_sec, tmp_dir, args.out,
                    ai_models, clip_fps, t_start,
                )
            if fb_res["coveredSec"] > res["coveredSec"]:
                res = fb_res

        if not res["ok"]:
            try:
                if os.path.exists(args.out):
                    os.unlink(args.out)
            except Exception:
                pass
            print(json.dumps({
                "ok": False,
                "error": f"incomplete_stream ({res['coveredSec']}s/{res['duration']}s): {res['err'] or 'stream_unreadable'}"
            }), flush=True)
            sys.exit(1)

        cov_pct = int(round(min(1.0, res["covRatio"]) * 100))
        count = write_webvtt(res["cues"], args.out, res["duration"], is_final=True, model_names=model_names, coverage=f"{cov_pct}/100")
        emit_progress(100, res["duration"], res["duration"], "done", count, count > 0)
        elapsed = round(time.monotonic() - t_start, 2)
        print(json.dumps({
            "ok": True,
            "models": model_names,
            "cueCount": count,
            "audioCues": res["audioCues"],
            "videoCues": res["videoCues"],
            "aiCues": res["aiCues"],
            "duration": res["duration"],
            "coveredSec": res["coveredSec"],
            "mode": res.get("mode", "single_stream"),
            "elapsedSec": elapsed,
        }), flush=True)
    finally:
        try:
            shutil.rmtree(tmp_dir, ignore_errors=True)
        except Exception:
            pass


if __name__ == "__main__":
    main()
