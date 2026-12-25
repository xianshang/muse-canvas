#!/usr/bin/env python3
"""TTS / ASR provider interfaces (replaceable) with mock implementations.

Mocks do NOT call any real speech model: MockTTS synthesizes a placeholder
tone track so the mixing pipeline can be exercised end to end; MockASR
returns the dialogue lines it was given as timed cues. Real providers
(e.g. a local faster-whisper ASR or a TTS service) implement the same
interface later.
"""
import math
import struct
import wave
from pathlib import Path


class TTSProvider:
    name = "abstract"

    def synthesize(self, text, out_path, voice="", seconds=None):
        raise NotImplementedError


class ASRProvider:
    name = "abstract"

    def transcribe(self, audio_path, hints=None):
        """Return [{'start': float, 'end': float, 'text': str}, ...]."""
        raise NotImplementedError


class MockTTS(TTSProvider):
    name = "mock-tts(placeholder tone, not real speech)"

    def synthesize(self, text, out_path, voice="", seconds=None):
        seconds = seconds or max(1.0, len(text) * 0.22)
        rate = 48000
        frames = int(rate * seconds)
        # gentle two-tone placeholder, clearly not a voice
        with wave.open(str(out_path), "wb") as w:
            w.setnchannels(1); w.setsampwidth(2); w.setframerate(rate)
            buf = bytearray()
            for i in range(frames):
                t = i / rate
                env = min(1.0, t * 8, (seconds - t) * 8)
                v = 0.18 * env * (math.sin(2 * math.pi * 330 * t) +
                                  0.5 * math.sin(2 * math.pi * 495 * t))
                buf += struct.pack("<h", int(max(-1, min(1, v)) * 32767))
            w.writeframes(bytes(buf))
        return {"path": str(out_path), "seconds": seconds,
                "provider": self.name, "text": text}


class MockASR(ASRProvider):
    name = "mock-asr(echoes known dialogue, not real transcription)"

    def transcribe(self, audio_path, hints=None):
        cues, t = [], 0.0
        for line in (hints or []):
            dur = max(1.0, len(line) * 0.22)
            cues.append({"start": round(t, 3), "end": round(t + dur, 3),
                         "text": line})
            t += dur
        return cues


def align_cues(cues, schedule):
    """Shift ASR/TTS cues onto the composed timeline.

    schedule: [{'start': float, 'duration': float}, ...] per shot; cues are
    assumed to be per-shot in order and clamped inside their shot window.
    """
    out = []
    for cue, shot in zip(cues, schedule):
        start = shot["start"] + min(cue["start"], shot["duration"])
        end = shot["start"] + min(cue["end"], shot["duration"])
        if end > start:
            out.append({"start": round(start, 3), "end": round(end, 3),
                        "text": cue["text"]})
    return out
