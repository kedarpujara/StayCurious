// pcm.ts — browser audio helpers for the shared streaming transcription
// spec (docs/voice-streaming.md).
//
// The broker/Meta realtime protocol takes raw PCM16 only, so the
// browser capture tap (Float32 samples at the AudioContext's native
// rate, usually 44.1/48 kHz) is downsampled to 16 kHz PCM16 here. The
// same retained PCM frames are assembled into a WAV for the batch
// fallback — WAV is the only container the batch pipeline accepts, so
// no WebM/Opus recording is ever produced on this path.

export const STREAM_SAMPLE_RATE = 16000;

/** 100 ms of 16 kHz mono PCM16 silence — the warm-idle keepalive frame. */
export const SILENCE_FRAME_BYTES = (STREAM_SAMPLE_RATE * 2) / 10; // 3200

export function makeSilenceFrame(): Uint8Array {
  return new Uint8Array(SILENCE_FRAME_BYTES);
}

/**
 * Downsample Float32 samples from `inputRate` to 16 kHz and encode as
 * little-endian PCM16. Linear interpolation; adequate for speech and
 * identical in shape to the quillist-web capture helper.
 */
export function float32ToPcm16(input: Float32Array, inputRate: number): Uint8Array {
  if (inputRate === STREAM_SAMPLE_RATE) {
    return encodePcm16(input);
  }
  const ratio = inputRate / STREAM_SAMPLE_RATE;
  const outLength = Math.floor(input.length / ratio);
  const downsampled = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const srcIndex = i * ratio;
    const lo = Math.floor(srcIndex);
    const hi = Math.min(lo + 1, input.length - 1);
    const frac = srcIndex - lo;
    downsampled[i] = input[lo] * (1 - frac) + input[hi] * frac;
  }
  return encodePcm16(downsampled);
}

function encodePcm16(samples: Float32Array): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  return out;
}

/** Assemble retained 16 kHz PCM16 frames into a canonical WAV blob. */
export function pcmFramesToWavBlob(frames: Uint8Array[], sampleRate = STREAM_SAMPLE_RATE): Blob {
  let pcmBytes = 0;
  for (const frame of frames) pcmBytes += frame.byteLength;
  const buffer = new ArrayBuffer(44 + pcmBytes);
  const view = new DataView(buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + pcmBytes, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, 'data');
  view.setUint32(40, pcmBytes, true);
  const bytes = new Uint8Array(buffer);
  let offset = 44;
  for (const frame of frames) {
    bytes.set(frame, offset);
    offset += frame.byteLength;
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

/** Total seconds of 16 kHz PCM16 across the retained frames. */
export function pcmDurationSeconds(frames: Uint8Array[], sampleRate = STREAM_SAMPLE_RATE): number {
  let bytes = 0;
  for (const frame of frames) bytes += frame.byteLength;
  return bytes / (sampleRate * 2);
}
