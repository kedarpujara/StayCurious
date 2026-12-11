# Voice streaming — the shared transcription spec

StayCurious chat voice, the Quillist app (Home composer), and
quillist.co Home all run the SAME streaming transcription design
against the SAME backend: the `asr-stream-broker` Supabase Edge
Function on project quillist-web (`zcisowghdthjtgxfnffg`). This file
is the StayCurious copy of the spec; the canonical statement also
lives in the header of the Quillist app's `museStreamClient.ts`
(PR #111) and in `liveDraft.ts` / `museStreamClient.ts` here under
`src/lib/voice/` — those two files are byte-mirrored from the app.
**If you change a stage here, change it in every client; the stages
are the contract.**

Why shared is possible with zero auth rework: StayCurious sessions
are Supabase sessions on the same project/auth pool as Quillist, and
the broker authenticates any user JWT from that pool. StayCurious
therefore uses the broker exactly as the app does — no Deepgram, no
provider key in the browser (the old `/api/voice/token` route handed
the raw Deepgram project key to any signed-in browser; it is gone).

## The seven stages

1. **HANDSHAKE-ACK** — open `wss://<supabase>/functions/v1/asr-stream-broker?sessionId=<id>`,
   send the handshake config frame first (`supabaseAccessToken`,
   `audioEncoding: "PCM_16KHZ"`, `model: "muse-voice-transcribe-1.0"`,
   `mode: "ENDPOINTING"`, `partialMode: "CUMULATIVE"`,
   `languageBias: ["English"]`), and send NO audio until the ACK
   frame lands (the only frame with no `type`). Audio captured
   before the ACK is buffered locally (bounded, ~5 s) — recording
   never waits on setup.
2. **BUFFERED FLUSH** — on ACK, flush the pre-roll buffer, then pace
   live frames at ~real time. Pre-warming (below) shrinks stage 1's
   cost; it changes no stage.
3. **PARTIALS ARE DISPLAY-ONLY** — `transcript` events are cumulative
   per turn: each replaces the last and may revise or remove text.
   They render as the live draft and are NEVER persisted as a
   transcript. A turn's only final is its `speechComplete` event.
   `LiveDraft` reduces events to draft text, keyed by turnId in
   first-seen order; it exposes `settledText` (finals only) and
   `hasOpenTurn`.
4. **DRAIN** — on stop, stop the capture first so every spoken frame
   has been sent; only then finalize.
5. **ENDSTREAM** — send `{"type":"endStream"}` and nothing after it
   (late frames are dropped client-side, never forwarded).
6. **AWAIT FINAL** — keep reading until the server closes (1000)
   after its flush; closing the socket early discards pending
   events. `endStreamAndSettle(timeoutMs = 5000)` resolves on the
   server close (primary), on a 1 s no-open-turn quiet window
   (fallback), or at the bound, and reports
   `{ text, settledText, settled, waitedMs }`. Only then is the draft
   handed to the composer — a partial never settles a draft.
7. **BATCH FALLBACK** — the retained recording is transcribed by the
   batch pipeline; its result supersedes the draft whenever it
   lands. The original audio is always kept, whatever any stage
   does.

## Post-stop latency rule (Kedar, Dec 11 2026)

Post-stop latency is half the product requirement: the benchmark is
Meta Muse (nearly instant). Therefore:

- The **settled STREAM final is what appears in the input, the
  moment it settles** — display is never gated on a batch/canonical
  job. Measured provider settle after endStream is ~0.1–0.35 s.
- Batch is **invisible reconciliation/fallback only**: it runs when
  the stream errored or did not settle, and replaces the displayed
  text only if it produces text where the stream's was missing or
  unsettled.
- Stop→text-displayed is measured client-side on every stop
  (`useMuseVoice` → `lastSettleMs`, also logged as
  `[voice] stop→settled-display …ms`).

## Pre-warm (on intent)

Connection setup dominates time-to-first-partial (Dec 11 2026
research: cold setup p50 ~700 ms / p95 ~1.1 s; warm TTFT is then
almost all model time). `src/lib/voice/warmStream.ts` mirrors the
app's approved Home design:

- Warm when a voice surface opens (any `useMuseVoice` mount).
- Hold warm-idle by pacing 100 ms PCM silence frames at real time
  (the endpoint has no JSON keepalive; sub-real-time ingress for
  ~10 s closes the socket 1008). Silence is billed as audio; a
  2-minute hold ≈ $0.006.
- A recording consumes the warm session; a fresh one is warmed
  immediately and held ~2 minutes after each recording, then closed.
- Close on pagehide / tab-hidden (the app's close-on-backgrounding
  rule).

## StayCurious specifics

- Capture: `getUserMedia` → AudioContext → ScriptProcessorNode tap
  (deprecated but universal; AudioWorklet is the noted follow-up,
  same as quillist-web) → downsample to 16 kHz PCM16
  (`src/lib/voice/pcm.ts`). The retained PCM frames are assembled
  into a **WAV** for the fallback — never WebM/Opus, which the
  WAV-only batch pipeline cannot read.
- Batch fallback route: `POST /api/voice/transcribe` (multipart
  `audio` WAV) → Meta `POST https://api.meta.ai/v1/asr/transcribe`
  with the same settings shape as the Quillist worker. Requires
  `META_MODEL_API_KEY` in the StayCurious Vercel env; without it the
  route answers 501 and voice degrades to stream-only.
- Hook: `useMuseVoice()` (`src/hooks/useMuseVoice.ts`) — the old
  `useDeepgram()` contract plus `isSettling`, `stopAndSettle()`,
  and `lastSettleMs`. Consumers must `await stopAndSettle()` rather
  than reading transcript state after a fire-and-forget stop (the
  old 300 ms setTimeout pattern is what truncated transcripts).
- Resilience: the stream is disposable. Mid-recording socket drops
  reconnect with a fresh session (draft survives in `LiveDraft`) up
  to 3 times; after that the recording continues silently and the
  batch fallback reconciles on stop.
