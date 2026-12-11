import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'

// POST /api/voice/transcribe — batch fallback for voice input
// (docs/voice-streaming.md, spec stage 7).
//
// The live path is the asr-stream-broker WebSocket; its SETTLED stream
// final is what the user sees. This route exists only for when the
// stream failed or never settled: the client uploads the retained
// recording (WAV assembled from the same PCM capture tap — the batch
// pipeline accepts WAV only) and this route runs the same Meta batch
// call the Quillist worker makes, returning the canonical text.
//
// Requires META_MODEL_API_KEY in this project's Vercel env. When it is
// unset the route answers 501 and the client keeps the best stream
// text it has — voice input still works, just without the fallback.

export const maxDuration = 60

const MAX_AUDIO_BYTES = 32 * 1024 * 1024 // provider request cap (413)
const MAX_AUDIO_SECONDS = 600 // provider per-request cap (400)

function wavDurationSeconds(bytes: Uint8Array): number | null {
  // Minimal RIFF scan for the fmt chunk's sample rate + data size.
  if (bytes.length < 44) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const tag = (o: number) =>
    String.fromCharCode(bytes[o], bytes[o + 1], bytes[o + 2], bytes[o + 3])
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return null
  let sampleRate = 0
  let dataBytes = 0
  let offset = 12
  while (offset + 8 <= bytes.length) {
    const id = tag(offset)
    const size = view.getUint32(offset + 4, true)
    if (id === 'fmt ') sampleRate = view.getUint32(offset + 12, true)
    if (id === 'data') {
      dataBytes = size
      break
    }
    offset += 8 + size + (size % 2)
  }
  if (!sampleRate || !dataBytes) return null
  return dataBytes / (sampleRate * 2) // mono PCM16
}

export async function POST(request: Request) {
  try {
    const supabase = await createClient()
    const {
      data: { user },
    } = await supabase.auth.getUser()
    if (!user) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const apiKey = process.env.META_MODEL_API_KEY
    if (!apiKey) {
      return NextResponse.json(
        { error: 'Batch transcription not configured' },
        { status: 501 }
      )
    }

    const form = await request.formData()
    const audio = form.get('audio')
    if (!(audio instanceof Blob)) {
      return NextResponse.json({ error: 'Missing audio file' }, { status: 400 })
    }
    if (audio.size > MAX_AUDIO_BYTES) {
      return NextResponse.json({ error: 'Audio too large' }, { status: 413 })
    }
    const wavBytes = new Uint8Array(await audio.arrayBuffer())
    const durationSec = wavDurationSeconds(wavBytes)
    if (durationSec === null) {
      return NextResponse.json(
        { error: 'Audio must be WAV (mono PCM16)' },
        { status: 400 }
      )
    }
    if (durationSec > MAX_AUDIO_SECONDS) {
      return NextResponse.json(
        { error: 'Audio longer than 10 minutes' },
        { status: 400 }
      )
    }

    // Same call shape as the Quillist batch worker
    // (supabase/functions/_shared/transcription/muse.ts).
    const settings = {
      mode: 'ENDPOINTING',
      model: 'muse-voice-transcribe-1.0',
      audioEncoding: 'WAV',
      languageBias: 'English',
    }
    const upstream = new FormData()
    upstream.append(
      'request',
      new Blob([JSON.stringify(settings)], { type: 'application/json' })
    )
    upstream.append('audio', new Blob([wavBytes], { type: 'audio/wav' }), 'segment.wav')

    const res = await fetch('https://api.meta.ai/v1/asr/transcribe', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body: upstream,
    })
    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      console.error('Batch transcription failed:', res.status, detail.slice(0, 300))
      return NextResponse.json(
        { error: 'Transcription provider error' },
        { status: 502 }
      )
    }
    const data = (await res.json()) as {
      sessionId?: string
      transcript?: string
      audioDurationMs?: number
    }
    return NextResponse.json({
      transcript: data.transcript ?? '',
      sessionId: data.sessionId ?? null,
      audioDurationMs: data.audioDurationMs ?? null,
    })
  } catch (error) {
    console.error('Voice transcribe error:', error)
    return NextResponse.json({ error: 'Failed to transcribe audio' }, { status: 500 })
  }
}
