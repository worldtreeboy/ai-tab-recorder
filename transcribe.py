"""Transcribe a local audio or video file and print the saved text file's path."""

import argparse
from array import array
from itertools import chain, count
import os
from pathlib import Path
import sys
import tempfile


SAMPLE_RATE = 16000
MAX_UPLOAD_SAMPLES = SAMPLE_RATE * 60 * 60 * 2


def _model_directory() -> Path:
    from huggingface_hub import snapshot_download

    cache_root = Path(os.environ.get("LOCALAPPDATA", Path.home() / ".cache"))
    directory = cache_root / "AI Tab Recorder" / "models" / "base"
    files = ["config.json", "model.bin", "tokenizer.json", "vocabulary.txt"]
    if not all((directory / name).is_file() for name in files):
        print("Downloading the speech model for first use…", file=sys.stderr, flush=True)
        snapshot_download(
            "Systran/faster-whisper-base",
            revision="ebe41f70d5b6dfa9166e2c581c45c9c0cfc57b66",
            allow_patterns=files,
            local_dir=directory,
        )
    return directory


def _save_transcript(media: Path, lines: list[str]) -> Path:
    # Publish the complete UTF-8 file only once the final write has succeeded.
    output = tempfile.NamedTemporaryFile(
        dir=media.parent, prefix=".transcript-", suffix=".tmp", delete=False,
        mode="w", encoding="utf-8",
    )
    temporary = Path(output.name)
    try:
        with output:
            output.write("\n".join(lines) + "\n")
        for index in count(1):
            stem = media.stem if index == 1 else f"{media.stem} ({index})"
            destination = media.with_name(stem + ".txt")
            try:
                if os.name == "nt":
                    temporary.rename(destination)  # Windows fails if the target exists.
                else:
                    os.link(temporary, destination)
                return destination
            except FileExistsError:
                continue
    finally:
        temporary.unlink(missing_ok=True)


def transcribe_file(path: Path, *, webm_only=False) -> Path:
    """Return the path of a new plain-text transcript next to the chosen media."""
    import av
    import numpy as np
    from faster_whisper import WhisperModel

    path = Path(path).expanduser().resolve(strict=True)
    if not path.is_file():
        raise ValueError("Choose an audio or video file.")
    def reject_external_resource(*_):
        raise ValueError("Use a self-contained media file.")

    samples = array("f")
    try:
        # Grant the demuxer only this already-open file. Uploads always use the WebM demuxer.
        with path.open("rb") as source, av.open(
            source, format="webm" if webm_only else None,
            options={"protocol_whitelist": "none"}, io_open=reject_external_resource,
        ) as media:
            if not media.streams.audio:
                raise ValueError("This file has no audio track.")
            resampler = av.AudioResampler(format="flt", layout="mono", rate=SAMPLE_RATE)
            for frame in chain(media.decode(audio=0), (None,)):
                for chunk in resampler.resample(frame):
                    if webm_only and len(samples) + chunk.samples > MAX_UPLOAD_SAMPLES:
                        raise ValueError("A recording can contain up to two hours of audio per upload.")
                    samples.frombytes(chunk.to_ndarray().tobytes())
    except av.FFmpegError as exc:
        raise ValueError(f"Could not decode audio from {path.name}.") from exc
    if not samples:
        raise ValueError("The audio track is empty.")
    audio = np.frombuffer(samples, dtype=np.float32)
    if not audio.any():
        raise ValueError("No speech was detected. The audio track is empty or silent.")

    model = WhisperModel(str(_model_directory()), device="cpu", compute_type="int8", local_files_only=True)
    segments, info = model.transcribe(audio, vad_filter=True)
    if info.duration_after_vad == 0:
        raise ValueError("No speech was detected in this recording.")
    lines = [segment.text.strip() for segment in segments if segment.text.strip()]
    if not lines:
        raise ValueError("No speech was detected in this recording.")
    return _save_transcript(path, lines)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--webm", action="store_true", help="Decode a browser WebM upload with bounded duration.")
    parser.add_argument("media", type=Path, help="Path to the audio or video file")
    try:
        args = parser.parse_args()
        print(transcribe_file(args.media, webm_only=args.webm))
    except Exception as exc:
        sys.exit(str(exc))
