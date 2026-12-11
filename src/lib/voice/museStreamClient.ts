// museStreamClient.ts — realtime transcription client for the live draft.
//
// Talks to the asr-stream-broker Edge Function (never to Meta directly:
// the realtime endpoint takes the account's full API key inside the
// handshake frame, so the socket must be owned server-side — see the
// broker's header comment). This client sends handshake CONFIG only; the
// broker validates the Supabase access token and injects the credential.
//
// Protocol (Meta Model API, Muse Voice Transcribe realtime):
// - Connect wss://<broker>?sessionId=<id>; first frame = handshake JSON.
// - The server's first reply is the ACK ({"sessionId": ...}, the only
//   frame with no `type`); no audio may be sent before it — PCM is
//   buffered client-side until then (capped; the mic starts instantly,
//   the draft simply starts when the ACK lands).
// - Audio: raw PCM16 frames paced at ~real time by the capture source.
// - Events: speechStart / transcript (cumulative partials) / speaker /
//   speechEnd / speechComplete (final). Unknown types are ignored.
// - End: {"type":"endStream"}; the server flushes and closes 1000.
//
// Resilience: the stream is disposable by design. If the socket drops
// mid-recording, the client reconnects with a fresh session (draft
// state lives in LiveDraft and survives) up to MAX_RECONNECTS times;
// after that it reports onError once and goes quiet — the recording
// itself is never affected, and the batch pipeline remains canonical.
//
// ────────────────────────────────────────────────────────────────────
// THE STREAMING TRANSCRIPTION SPEC — the single finalize state
// machine every client mirrors (this app, quillist.co Home, and the
// StayCurious web chat). If you change a stage here, change it in
// every client; the stages are the contract.
//
//   1. HANDSHAKE-ACK — open the socket, send the handshake config
//      frame (auth rides in it), and send NO audio until the ACK
//      frame lands. Audio captured before the ACK is buffered
//      locally (bounded, ~5 s) — recording never waits on setup.
//   2. BUFFERED FLUSH — on ACK, flush the pre-roll buffer, then pace
//      live frames at ~real time. (Pre-warming the connection before
//      the record tap shrinks stage 1's cost; it changes no stage.)
//   3. PARTIALS ARE DISPLAY-ONLY — `transcript` events are cumulative
//      per turn: each replaces the last and may revise or remove
//      text. They render as the live draft and are NEVER persisted
//      as a transcript. A turn's only final is its `speechComplete`
//      (ENDPOINTING) / `final:true` event (PUSH_TO_TALK).
//   4. DRAIN — on stop, stop the capture first so every spoken frame
//      has been sent; only then finalize.
//   5. ENDSTREAM — send {"type":"endStream"} and nothing after it
//      (late frames are dropped client-side, never forwarded).
//   6. AWAIT FINAL — keep reading until the server closes (1000)
//      after its flush; closing the socket early discards pending
//      events. Bounded wait (STREAM_SETTLE_TIMEOUT_MS); the result
//      reports whether every turn actually settled. Only then is
//      the draft handed to the composer — a partial never settles
//      a draft. See endStreamAndSettle() and LiveDraft.
//   7. BATCH FALLBACK — the retained recording file is transcribed
//      by the batch pipeline; its result is the canonical transcript
//      and supersedes the draft whenever it lands. The original
//      audio is always kept, whatever any stage does.
// ────────────────────────────────────────────────────────────────────

import { LiveDraft } from './liveDraft';

export type MuseStreamState = 'connecting' | 'live' | 'closed' | 'failed';

export interface StreamSettleResult {
  /** Draft text when the wait ended (finals, plus any still-open partial tail). */
  text: string;
  /** Finals only — the settled portion of the draft. */
  settledText: string;
  /**
   * True when every turn had its post-processed final by the time the
   * wait ended. False means the wait hit its bound (or the socket died)
   * with a turn still open: `text` then ends in a partial and must not
   * be presented as the finished transcript.
   */
  settled: boolean;
  waitedMs: number;
}

/** Default bound for the stop-time settle wait. */
export const STREAM_SETTLE_TIMEOUT_MS = 5000;

export interface MuseStreamClientOptions {
  /** wss URL of the asr-stream-broker function (no query string). */
  brokerUrl: string;
  /** The signed-in user's Supabase access token (JWT). */
  accessToken: string;
  sampleRate: 16000 | 24000;
  /** Called with the full draft text whenever it changes. */
  onDraft?: (text: string) => void;
  /** Called once if streaming gives up (recording continues silently). */
  onError?: (error: Error) => void;
  onStateChange?: (state: MuseStreamState) => void;
}

const MAX_RECONNECTS = 3;
/** ~5 s of 16 kHz mono PCM16 — pre-ACK buffer cap. */
const MAX_BUFFERED_BYTES = 16000 * 2 * 5;

interface RealtimeEvent {
  type?: string;
  sessionId?: string;
  turnId?: string;
  transcript?: string;
}

export class MuseStreamClient {
  readonly draft = new LiveDraft();

  private opts: MuseStreamClientOptions;
  private ws: WebSocket | null = null;
  private acked = false;
  private intentionalClose = false;
  private endingStream = false;
  private lastEventAt = 0;
  private settleResolvers: Array<() => void> = [];
  private reconnects = 0;
  private errorReported = false;
  private buffered: Uint8Array[] = [];
  private bufferedBytes = 0;
  private sessionSeq = 0;

  constructor(opts: MuseStreamClientOptions) {
    this.opts = opts;
  }

  connect(): void {
    this.intentionalClose = false;
    this.endingStream = false;
    this.openSocket();
  }

  private openSocket(): void {
    const sessionId = `app-${Date.now()}-${this.sessionSeq++}`;
    const url = `${this.opts.brokerUrl}?sessionId=${encodeURIComponent(sessionId)}`;
    this.opts.onStateChange?.(this.acked ? 'live' : 'connecting');
    // Auth rides in the handshake frame (sent on open below): browser
    // and RN WebSocket header support is inconsistent, and the broker
    // accepts the in-frame token from every client.
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    this.ws = ws;
    this.acked = false;

    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          supabaseAccessToken: this.opts.accessToken,
          audioEncoding: this.opts.sampleRate === 24000 ? 'PCM_24KHZ' : 'PCM_16KHZ',
          model: 'muse-voice-transcribe-1.0',
          mode: 'ENDPOINTING',
          partialMode: 'CUMULATIVE',
          languageBias: ['English'],
        })
      );
    };

    ws.onmessage = (event: { data: unknown }) => {
      this.lastEventAt = Date.now();
      if (typeof event.data !== 'string') return;
      let msg: RealtimeEvent;
      try {
        msg = JSON.parse(event.data) as RealtimeEvent;
      } catch {
        return;
      }
      if (msg.type === undefined && msg.sessionId) {
        // Handshake ACK — audio may flow now.
        this.acked = true;
        this.reconnects = 0;
        this.opts.onStateChange?.('live');
        this.flushBuffer();
        return;
      }
      if (msg.type === 'transcript' && typeof msg.transcript === 'string') {
        this.draft.applyPartial(msg.turnId ?? null, msg.transcript);
        this.opts.onDraft?.(this.draft.text);
      } else if (msg.type === 'speechComplete' && typeof msg.transcript === 'string') {
        this.draft.applyFinal(msg.turnId ?? null, msg.transcript);
        this.opts.onDraft?.(this.draft.text);
      }
      // speechStart / speaker / speechEnd and unknown types: ignored.
    };

    ws.onerror = () => {
      // onclose follows and drives the reconnect logic.
    };

    ws.onclose = () => {
      this.ws = null;
      this.acked = false;
      if (this.intentionalClose) {
        this.opts.onStateChange?.('closed');
        this.resolveSettleWaiters();
        return;
      }
      if (this.endingStream) {
        // The server closes the socket once the endStream flush is
        // done — that close IS the settle signal, not a dropped
        // connection. Never reconnect a stream that was ended.
        this.opts.onStateChange?.('closed');
        this.resolveSettleWaiters();
        return;
      }
      if (this.reconnects < MAX_RECONNECTS) {
        this.reconnects += 1;
        this.openSocket();
      } else {
        this.opts.onStateChange?.('failed');
        if (!this.errorReported) {
          this.errorReported = true;
          this.opts.onError?.(new Error('Live transcription connection lost'));
        }
      }
    };
  }

  /** Feed one PCM16 chunk from the capture source, in real time. */
  sendPcm(chunk: Uint8Array): void {
    if (this.intentionalClose) return;
    // After endStream the documented protocol is "send nothing
    // more": late capture frames are dropped, never forwarded.
    if (this.endingStream) return;
    if (this.ws && this.acked && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(chunk.slice().buffer as ArrayBuffer);
      return;
    }
    // Not live yet (connecting / reconnecting): buffer briefly.
    this.buffered.push(chunk);
    this.bufferedBytes += chunk.byteLength;
    while (this.bufferedBytes > MAX_BUFFERED_BYTES && this.buffered.length > 1) {
      const dropped = this.buffered.shift();
      if (dropped) this.bufferedBytes -= dropped.byteLength;
    }
  }

  private flushBuffer(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const pending = this.buffered;
    this.buffered = [];
    this.bufferedBytes = 0;
    for (const chunk of pending) {
      this.ws.send(chunk.slice().buffer as ArrayBuffer);
    }
  }

  /** Half-close input: the server flushes pending finals, then closes. */
  endStream(): void {
    this.endingStream = true;
    this.lastEventAt = Date.now();
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'endStream' }));
      } catch {
        // Already gone — the draft is disposable.
      }
    }
  }

  /**
   * End the stream and wait — bounded — until it has SETTLED. The
   * primary signal is the server's own close: the documented stop
   * sequence is drain → endStream → send nothing more → keep reading
   * until the server closes (1000), because closing the socket from
   * the client side can discard pending events. Resolves when that
   * close arrives, when the draft has had no open turn for a 1 s
   * quiet window (fallback for a relay that never forwards the
   * close), or when `timeoutMs` elapses.
   *
   * This replaces the old fixed 600 ms post-stop grace, which raced
   * the flush: a turn still open at snapshot time was dropped whole
   * (Dec 11, 2026: a saved entry's settled text ended mid-sentence —
   * "…it was very stressful to just" — while the turn's final, which
   * arrived moments later, never reached the draft). Measured
   * provider settle after endStream is ~0.1–0.35 s; the 5 s default
   * bound leaves ample room for the broker hop and a slow network,
   * and while the wait runs the caller keeps the control in its
   * stopping state, so a slow flush shows progress — never a
   * silently truncated transcript.
   */
  async endStreamAndSettle(
    timeoutMs: number = STREAM_SETTLE_TIMEOUT_MS,
  ): Promise<StreamSettleResult> {
    const startedAt = Date.now();
    this.endStream();
    if (this.ws) {
      await new Promise<void>((resolve) => {
        const done = () => {
          clearInterval(timer);
          resolve();
        };
        this.settleResolvers.push(done);
        const timer = setInterval(() => {
          if (!this.ws) {
            this.resolveSettleWaiters();
            return;
          }
          if (Date.now() - startedAt >= timeoutMs) {
            this.resolveSettleWaiters();
            return;
          }
          if (!this.draft.hasOpenTurn && Date.now() - this.lastEventAt >= 1000) {
            this.resolveSettleWaiters();
          }
        }, 50);
      });
    }
    return {
      text: this.draft.text,
      settledText: this.draft.settledText,
      settled: !this.draft.hasOpenTurn,
      waitedMs: Date.now() - startedAt,
    };
  }

  private resolveSettleWaiters(): void {
    const waiters = this.settleResolvers;
    this.settleResolvers = [];
    for (const resolve of waiters) resolve();
  }

  /** Terminal close (recording stopped or cancelled). No reconnect. */
  close(): void {
    this.intentionalClose = true;
    this.buffered = [];
    this.bufferedBytes = 0;
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // noop
      }
      this.ws = null;
    }
    this.opts.onStateChange?.('closed');
  }
}
