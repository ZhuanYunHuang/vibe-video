"""保持音色（共振峰）的变调脚本。

优先使用 Rubber Band（专业的时间/音高处理，立体声相位一致、对音乐和人声都干净），
找不到时回退到 Praat（parselmouth）的 Manipulation + PSOLA。
两种方式都只移动基频 / 做相位声码器处理，共振峰保持，时长不变。
"""

import os
import subprocess
import sys
import wave
from pathlib import Path

import numpy as np


def find_rubberband() -> str | None:
    from_env = os.environ.get("RUBBERBAND_PATH")
    if from_env and Path(from_env).is_file():
        return from_env
    exe_name = "rubberband.exe" if os.name == "nt" else "rubberband"
    local = Path(__file__).resolve().parents[1] / "tools" / "rubberband" / exe_name
    if local.is_file():
        return str(local)
    return None


def shift_with_rubberband(exe: str, src: str, dst: str, semitones: float) -> None:
    # -q 静默、-3 高精度 R3 引擎、-F 保持共振峰、--centre-focus 避免左右声道相位错开（人声发虚/发杂）
    proc = subprocess.run(
        [exe, "-q", "-3", "--centre-focus", "-F", f"-p{semitones}", src, dst],
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0 or not Path(dst).is_file():
        message = (proc.stderr or proc.stdout or "").strip()
        raise RuntimeError(message[-400:] or f"rubberband 退出码 {proc.returncode}")


def shift_channel(samples: np.ndarray, sample_rate: int, semitones: float) -> np.ndarray:
    # 仅回退路径才需要 Praat
    import parselmouth
    from parselmouth.praat import call

    ratio = 2.0 ** (semitones / 12.0)
    sound = parselmouth.Sound(samples, sampling_frequency=sample_rate)
    # 音高范围放宽到 50–800Hz，兼容低音男声与高音；周期 0.01s
    manipulation = call(sound, "To Manipulation", 0.01, 50.0, 800.0)
    pitch_tier = call(manipulation, "Extract pitch tier")
    call(pitch_tier, "Multiply frequencies", sound.xmin, sound.xmax, ratio)
    call([pitch_tier, manipulation], "Replace pitch tier")
    result = call(manipulation, "Get resynthesis (overlap-add)")
    out = np.asarray(result.values, dtype=np.float64).reshape(-1)
    # PSOLA 重合成长度可能相差几个采样，补齐 / 裁剪到原长
    if out.size < samples.size:
        out = np.pad(out, (0, samples.size - out.size))
    return out[: samples.size]


def main() -> int:
    if len(sys.argv) != 4:
        print("用法: pitch-shift.py <input.wav> <output.wav> <semitones>", file=sys.stderr)
        return 2
    src, dst, raw_semitones = sys.argv[1], sys.argv[2], sys.argv[3]
    semitones = float(raw_semitones)

    rubberband = find_rubberband()
    if rubberband:
        try:
            shift_with_rubberband(rubberband, src, dst, semitones)
            return 0
        except Exception as exc:  # Rubber Band 不可用时回退 Praat
            print(f"Rubber Band 变调失败，回退 Praat：{exc}", file=sys.stderr)

    with wave.open(src, "rb") as reader:
        channels = reader.getnchannels()
        width = reader.getsampwidth()
        sample_rate = reader.getframerate()
        frames = reader.readframes(reader.getnframes())

    if width != 2:
        raise SystemExit(f"仅支持 16-bit PCM，当前 {width * 8}-bit")

    data = np.frombuffer(frames, dtype="<i2").astype(np.float64) / 32768.0
    if channels > 1:
        data = data.reshape(-1, channels)
        shifted = np.stack(
            [shift_channel(data[:, ch], sample_rate, semitones) for ch in range(channels)],
            axis=1,
        )
    else:
        shifted = shift_channel(data, sample_rate, semitones)

    # PSOLA 重合成可能超过 0 dBFS，硬裁剪会产生刺耳的失真，这里改为整段等比例压到 0.98
    peak = float(np.max(np.abs(shifted))) if shifted.size else 0.0
    if peak > 0.999:
        shifted = shifted * (0.98 / peak)

    pcm = (shifted * 32767.0).astype("<i2")
    with wave.open(dst, "wb") as writer:
        writer.setnchannels(channels)
        writer.setsampwidth(2)
        writer.setframerate(sample_rate)
        writer.writeframes(pcm.tobytes())
    return 0


if __name__ == "__main__":
    sys.exit(main())
