# /// script
# requires-python = ">=3.10"
# dependencies = ["sherpa-onnx==2.0.*", "numpy"]
# ///
"""Transcribe a folder of narration with per-character times, for publish-audio.mjs.

  uv run scripts/transcribe.py <audio folder> <output folder> --model <model folder> [--jobs 4]

Writes one <audio name>.json per file: {"dur": ms, "tokens": [[ms, text], ...]}.
Files that already have one are skipped, so a stopped run can be started again.

The model folder is sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17 plus
silero_vad.onnx, both from the asr-models release of k2-fsa/sherpa-onnx.
"""

import argparse
import json
import multiprocessing
import os
import subprocess
from pathlib import Path

import numpy as np
import sherpa_onnx

RATE = 16000
VAD_WINDOW = 512
BATCH = 8
THREADS = 3
AUDIO = {".opus", ".ogg", ".mp3", ".m4a", ".aac", ".flac", ".wav"}


def load(model):
    global recognizer, vad_config
    recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=str(model / "model.int8.onnx"), tokens=str(model / "tokens.txt"), num_threads=THREADS, language="zh")
    vad_config = sherpa_onnx.VadModelConfig()
    vad_config.sample_rate = RATE
    vad_config.silero_vad.model = str(model / "silero_vad.onnx")
    vad_config.silero_vad.threshold = 0.4
    vad_config.silero_vad.min_silence_duration = 0.25
    vad_config.silero_vad.max_speech_duration = 15


def speech(pcm):
    vad = sherpa_onnx.VoiceActivityDetector(vad_config, buffer_size_in_seconds=60)
    found = []

    def drain():
        while not vad.empty():
            found.append((vad.front.start, np.array(vad.front.samples)))
            vad.pop()

    for i in range(0, len(pcm) - VAD_WINDOW + 1, VAD_WINDOW):
        vad.accept_waveform(pcm[i:i + VAD_WINDOW])
        drain()
    vad.flush()
    drain()
    return found


def transcribe(job):
    source, target = job
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(source), "-ac", "1", "-ar", str(RATE), "-f", "f32le", "-"],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, check=True).stdout
    pcm = np.frombuffer(raw, np.float32)
    segments = speech(pcm)
    tokens = []
    for k in range(0, len(segments), BATCH):
        batch = []
        for start, samples in segments[k:k + BATCH]:
            stream = recognizer.create_stream()
            stream.accept_waveform(RATE, samples)
            batch.append((start, stream))
        recognizer.decode_streams([stream for _, stream in batch])
        for start, stream in batch:
            tokens += [[round((start / RATE + at) * 1000), token]
                       for token, at in zip(stream.result.tokens, stream.result.timestamps)]
    partial = target.with_suffix(".tmp")
    partial.write_text(json.dumps({"dur": round(len(pcm) * 1000 / RATE), "tokens": tokens}, ensure_ascii=False), "utf-8")
    os.replace(partial, target)
    return source.name


def main():
    args = argparse.ArgumentParser()
    args.add_argument("audio", type=Path)
    args.add_argument("out", type=Path)
    args.add_argument("--model", type=Path, required=True)
    args.add_argument("--jobs", type=int, default=4)
    args = args.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    jobs = [(f, args.out / f"{f.stem}.json") for f in sorted(args.audio.iterdir()) if f.suffix.lower() in AUDIO]
    jobs = [job for job in jobs if not job[1].exists()]
    with multiprocessing.get_context("spawn").Pool(args.jobs, load, (args.model,)) as pool:
        for n, name in enumerate(pool.imap(transcribe, jobs), 1):
            print(f"{n}/{len(jobs)} {name}", flush=True)


if __name__ == "__main__":
    main()
