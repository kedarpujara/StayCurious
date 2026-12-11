'use client'

// useMuseVoice — StayCurious voice input on the shared streaming
// transcription spec (docs/voice-streaming.md), replacing useDeepgram.
//
// Same return contract as the old Deepgram hook, plus:
//   isSettling    — true while a stop is draining + awaiting finals
//   stopAndSettle — stop and resolve with the SETTLED stream text
//   lastSettleMs  — measured stop→settled-display latency (client side)
//
// The settled STREAM final is what lands in the input, the moment it
// settles. The batch endpoint (/api/voice/transcribe) is invisible
// reconciliation/fallback only: it runs when the stream failed or did
// not settle, and its text replaces the display only if it wins.

import { useState, useCallback, useRef, useEffect } from 'react'
import { MuseStreamClient } from '@/lib/voice/museStreamClient'
import { float32ToPcm16, pcmFramesToWavBlob, STREAM_SAMPLE_RATE } from '@/lib/voice/pcm'
import {
  brokerUrl,
  getAccessToken,
  noteVoiceRecordingEnded,
  setWarmVoiceListeners,
  takeWarmVoiceStream,
  warmVoiceStream,
} from '@/lib/voice/warmStream'

export interface UseMuseVoiceReturn {
  isConnected: boolean
  isConnecting: boolean
  isListening: boolean
  isSettling: boolean
  transcript: string
  interimTranscript: string
  error: Error | null
  lastSettleMs: number | null
  startListening: () => Promise<void>
  stopListening: () => void
  stopAndSettle: () => Promise<string>
  reset: () => void
}

export function useMuseVoice(): UseMuseVoiceReturn {
  const [isConnected, setIsConnected] = useState(false)
  const [isConnecting, setIsConnecting] = useState(false)
  const [isListening, setIsListening] = useState(false)
  const [isSettling, setIsSettling] = useState(false)
  const [transcript, setTranscript] = useState('')
  const [interimTranscript, setInterimTranscript] = useState('')
  const [error, setError] = useState<Error | null>(null)
  const [lastSettleMs, setLastSettleMs] = useState<number | null>(null)

  const clientRef = useRef<MuseStreamClient | null>(null)
  const adoptedRef = useRef(false)
  const streamRef = useRef<MediaStream | null>(null)
  const audioCtxRef = useRef<AudioContext | null>(null)
  const processorRef = useRef<ScriptProcessorNode | null>(null)
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null)
  const pcmFramesRef = useRef<Uint8Array[]>([])
  const streamFailedRef = useRef(false)
  const settlingRef = useRef(false)

  /** Split the client draft into settled finals + open-turn partial. */
  const applyDraft = useCallback(() => {
    const draft = clientRef.current?.draft
    if (!draft) return
    const settled = draft.settledText
    const full = draft.text
    setTranscript(settled)
    if (!draft.hasOpenTurn) {
      setInterimTranscript('')
    } else if (settled && full.startsWith(settled)) {
      setInterimTranscript(full.slice(settled.length).trim())
    } else {
      setInterimTranscript(full)
    }
  }, [])

  const handleStreamError = useCallback((err: Error) => {
    // The stream is disposable: recording continues and the batch
    // fallback reconciles on stop. Only surface the error if nothing
    // was captured at all (handled at settle time).
    streamFailedRef.current = true
    console.warn('[voice] stream error (batch fallback will reconcile):', err)
  }, [])

  const stopCapture = useCallback(() => {
    if (processorRef.current) {
      try {
        processorRef.current.disconnect()
      } catch {
        // noop
      }
      processorRef.current.onaudioprocess = null
      processorRef.current = null
    }
    if (sourceRef.current) {
      try {
        sourceRef.current.disconnect()
      } catch {
        // noop
      }
      sourceRef.current = null
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => undefined)
      audioCtxRef.current = null
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop())
      streamRef.current = null
    }
  }, [])

  const closeClient = useCallback(() => {
    if (clientRef.current) {
      clientRef.current.close()
      clientRef.current = null
    }
    if (adoptedRef.current) {
      setWarmVoiceListeners({})
      adoptedRef.current = false
    }
  }, [])

  const startListening = useCallback(async () => {
    if (clientRef.current || settlingRef.current) return
    try {
      setError(null)
      streamFailedRef.current = false
      pcmFramesRef.current = []
      setIsConnecting(true)

      const token = await getAccessToken()
      if (!token) {
        throw new Error('Sign in to use voice input')
      }

      // Adopt the pre-warmed session if one is live; otherwise connect
      // fresh — the client buffers capture until the handshake ACK, so
      // recording starts now either way.
      let client = takeWarmVoiceStream()
      if (client) {
        adoptedRef.current = true
        clientRef.current = client
        setWarmVoiceListeners({ onDraft: applyDraft, onError: handleStreamError })
        setIsConnected(true)
      } else {
        client = new MuseStreamClient({
          brokerUrl: brokerUrl(),
          accessToken: token,
          sampleRate: STREAM_SAMPLE_RATE,
          onDraft: applyDraft,
          onError: handleStreamError,
          onStateChange: (state) => {
            if (state === 'live') setIsConnected(true)
            if (state === 'closed' || state === 'failed') setIsConnected(false)
          },
        })
        clientRef.current = client
        client.connect()
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
        },
      })
      streamRef.current = stream

      const AudioCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
      const audioCtx = new AudioCtor()
      audioCtxRef.current = audioCtx
      const source = audioCtx.createMediaStreamSource(stream)
      sourceRef.current = source
      // ScriptProcessor tap (deprecated but universal; AudioWorklet is
      // the noted follow-up, same as quillist-web's capture).
      const processor = audioCtx.createScriptProcessor(4096, 1, 1)
      processorRef.current = processor
      const activeClient = client
      processor.onaudioprocess = (event) => {
        const samples = event.inputBuffer.getChannelData(0)
        const pcm = float32ToPcm16(samples, audioCtx.sampleRate)
        pcmFramesRef.current.push(pcm)
        activeClient.sendPcm(pcm)
      }
      source.connect(processor)
      processor.connect(audioCtx.destination)

      setIsConnecting(false)
      setIsListening(true)
    } catch (err) {
      console.error('Failed to start listening:', err)
      setError(err instanceof Error ? err : new Error('Failed to start listening'))
      setIsConnecting(false)
      stopCapture()
      closeClient()
    }
  }, [applyDraft, handleStreamError, stopCapture, closeClient])

  const batchFallback = useCallback(async (): Promise<string | null> => {
    const frames = pcmFramesRef.current
    if (!frames.length) return null
    try {
      const wav = pcmFramesToWavBlob(frames)
      const form = new FormData()
      form.append('audio', wav, 'voice.wav')
      const res = await fetch('/api/voice/transcribe', { method: 'POST', body: form })
      if (!res.ok) return null
      const data = (await res.json()) as { transcript?: unknown }
      return typeof data.transcript === 'string' && data.transcript.trim()
        ? data.transcript.trim()
        : null
    } catch {
      return null
    }
  }, [])

  const stopAndSettle = useCallback(async (): Promise<string> => {
    const client = clientRef.current
    if (!client) return transcript
    if (settlingRef.current) return transcript
    settlingRef.current = true
    setIsSettling(true)
    const stopAt = performance.now()

    // DRAIN: stop capture first so every spoken frame has been sent;
    // only then finalize (spec stage 4).
    stopCapture()
    setIsListening(false)

    const result = await client.endStreamAndSettle()
    let finalText = result.settledText

    // The settled stream final is displayed the moment it settles —
    // never gated on the batch job.
    if (finalText) {
      setTranscript(finalText)
      setInterimTranscript('')
    }

    const needsFallback =
      streamFailedRef.current || !result.settled || (!finalText && !!result.text)
    if (needsFallback) {
      if (!finalText && result.text) {
        // Best available now (may end in a partial); batch reconciles.
        setTranscript(result.text)
        setInterimTranscript('')
        finalText = result.text
      }
      const batchText = await batchFallback()
      if (batchText) {
        finalText = batchText
        setTranscript(batchText)
        setInterimTranscript('')
      } else if (!finalText) {
        setError(new Error('Voice transcription failed — please try again'))
      }
    }

    const settleMs = Math.round(performance.now() - stopAt)
    setLastSettleMs(settleMs)
    // Client-side stop→text-displayed measurement (Kedar's post-stop
    // latency requirement, Dec 11 2026).
    console.info(
      `[voice] stop→settled-display ${settleMs}ms (settled=${result.settled}, streamWait=${result.waitedMs}ms)`
    )

    closeClient()
    setIsConnected(false)
    setIsSettling(false)
    settlingRef.current = false
    noteVoiceRecordingEnded()
    return finalText
  }, [transcript, stopCapture, batchFallback, closeClient])

  const stopListening = useCallback(() => {
    void stopAndSettle()
  }, [stopAndSettle])

  const reset = useCallback(() => {
    stopCapture()
    closeClient()
    pcmFramesRef.current = []
    streamFailedRef.current = false
    setTranscript('')
    setInterimTranscript('')
    setError(null)
    setIsListening(false)
    setIsConnecting(false)
    setIsConnected(false)
    setIsSettling(false)
    settlingRef.current = false
  }, [stopCapture, closeClient])

  // Pre-warm when the voice surface opens (spec: warm on intent).
  useEffect(() => {
    warmVoiceStream()
  }, [])

  // Cleanup capture/client on unmount (the warm session is the
  // manager's, not this hook's).
  useEffect(() => {
    return () => {
      stopCapture()
      if (clientRef.current) {
        clientRef.current.close()
        clientRef.current = null
      }
      if (adoptedRef.current) {
        setWarmVoiceListeners({})
        adoptedRef.current = false
      }
    }
  }, [stopCapture])

  return {
    isConnected,
    isConnecting,
    isListening,
    isSettling,
    transcript,
    interimTranscript,
    error,
    lastSettleMs,
    startListening,
    stopListening,
    stopAndSettle,
    reset,
  }
}
