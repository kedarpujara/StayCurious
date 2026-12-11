// warmStream.ts — pre-warm manager for the shared streaming
// transcription spec (docs/voice-streaming.md), mirroring the Quillist
// app's approved Home pre-warm design.
//
// Connection setup dominates time-to-first-partial (research, Dec 11
// 2026: cold setup p50 ~700 ms / p95 ~1.1 s before the handshake ACK;
// warm TTFT p50 ~830 ms is then almost all model time). So when a
// voice surface opens, a broker session is connected and handshaken
// BEFORE any record tap; the tap adopts it and audio flows the moment
// capture starts (the client buffers pre-ACK audio regardless, so a
// cold start still never loses speech — it just starts slower).
//
// Warm-idle holding: the realtime endpoint has no JSON keepalive —
// ingress must stay ~real time or the server closes the socket
// (1008). A warm session is therefore held open by pacing 100 ms PCM
// silence frames on a 100 ms schedule. A recording CONSUMES the warm
// session (endStream ends it); the manager immediately warms a fresh
// one and holds it for ~2 minutes after each recording, then closes.
// Warm state is also dropped on pagehide / tab-hidden (the app's
// "close on backgrounding" rule). Silence is billed as audio by the
// provider; a 2-minute hold costs ≈ $0.006 — negligible.

import { createClient } from '@/lib/supabase/client';
import { MuseStreamClient } from './museStreamClient';
import { makeSilenceFrame, STREAM_SAMPLE_RATE } from './pcm';

export function brokerUrl(): string {
  const base = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  return `${base.replace(/^http/, 'ws')}/functions/v1/asr-stream-broker`;
}

export async function getAccessToken(): Promise<string | null> {
  try {
    const supabase = createClient();
    const {
      data: { session },
    } = await supabase.auth.getSession();
    return session?.access_token ?? null;
  } catch {
    return null;
  }
}

const HOLD_MS = 120_000;
/** Discard a warm session whose JWT is close to its 1 h expiry. */
const MAX_WARM_AGE_MS = 50 * 60_000;

interface WarmListeners {
  onDraft?: (text: string) => void;
  onError?: (error: Error) => void;
}

let warmClient: MuseStreamClient | null = null;
let warmLive = false;
let warmCreatedAt = 0;
let pacingTimer: ReturnType<typeof setInterval> | null = null;
let closeTimer: ReturnType<typeof setTimeout> | null = null;
let listeners: WarmListeners = {};
let pageHooksInstalled = false;

function startPacing(): void {
  stopPacing();
  const silence = makeSilenceFrame();
  let nextDue = performance.now() + 100;
  pacingTimer = setInterval(() => {
    if (!warmClient || !warmLive) return;
    const now = performance.now();
    if (now - nextDue > 250) {
      // Tab slept / timer throttled: the session is likely dead
      // already (sub-real-time ingress closes server-side). Resync
      // the schedule rather than bursting catch-up frames.
      nextDue = now + 100;
      return;
    }
    nextDue += 100;
    warmClient.sendPcm(silence);
  }, 100);
}

function stopPacing(): void {
  if (pacingTimer) {
    clearInterval(pacingTimer);
    pacingTimer = null;
  }
}

function scheduleClose(): void {
  if (closeTimer) clearTimeout(closeTimer);
  closeTimer = setTimeout(() => {
    releaseWarmVoiceStream();
  }, HOLD_MS);
}

function installPageHooks(): void {
  if (pageHooksInstalled || typeof window === 'undefined') return;
  pageHooksInstalled = true;
  window.addEventListener('pagehide', () => releaseWarmVoiceStream());
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') releaseWarmVoiceStream();
  });
}

/**
 * Ensure a warm (connected, handshaken) broker session exists.
 * Idempotent; called when a voice surface opens and after each
 * recording ends.
 */
export function warmVoiceStream(): void {
  installPageHooks();
  if (warmClient) {
    scheduleClose();
    return;
  }
  void (async () => {
    const token = await getAccessToken();
    if (!token || warmClient) return;
    warmCreatedAt = Date.now();
    const client = new MuseStreamClient({
      brokerUrl: brokerUrl(),
      accessToken: token,
      sampleRate: STREAM_SAMPLE_RATE,
      onDraft: (text) => listeners.onDraft?.(text),
      onError: (error) => listeners.onError?.(error),
      onStateChange: (state) => {
        if (client !== warmClient) return;
        if (state === 'live') {
          warmLive = true;
          startPacing();
        } else if (state === 'closed' || state === 'failed') {
          warmLive = false;
          stopPacing();
          warmClient = null;
        }
      },
    });
    warmClient = client;
    warmLive = false;
    client.connect();
    scheduleClose();
  })();
}

/**
 * Adopt the warm session for a recording, if one is live. The caller
 * registers its draft/error listeners via setWarmVoiceListeners. The
 * manager immediately warms a replacement session.
 */
export function takeWarmVoiceStream(): MuseStreamClient | null {
  if (!warmClient || !warmLive) return null;
  if (Date.now() - warmCreatedAt > MAX_WARM_AGE_MS) {
    releaseWarmVoiceStream();
    return null;
  }
  const client = warmClient;
  warmClient = null;
  warmLive = false;
  stopPacing();
  if (closeTimer) {
    clearTimeout(closeTimer);
    closeTimer = null;
  }
  warmVoiceStream();
  return client;
}

export function setWarmVoiceListeners(next: WarmListeners): void {
  listeners = next;
}

/** A recording just ended: make sure a fresh warm session is held. */
export function noteVoiceRecordingEnded(): void {
  warmVoiceStream();
}

/** Close the warm session now (surface closed / page hidden). */
export function releaseWarmVoiceStream(): void {
  stopPacing();
  if (closeTimer) {
    clearTimeout(closeTimer);
    closeTimer = null;
  }
  if (warmClient) {
    const client = warmClient;
    warmClient = null;
    warmLive = false;
    client.close();
  }
}
