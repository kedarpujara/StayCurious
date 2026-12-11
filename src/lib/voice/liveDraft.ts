// liveDraft.ts — reduces Muse Voice Transcribe realtime events into the
// live draft text shown while recording.
//
// The realtime protocol emits, per utterance ("turn"): cumulative
// `transcript` partials, then a post-processed `speechComplete` final.
// Turns may overlap (a later turn can open before an earlier turn's
// final lands), so state is keyed by turnId and rendered in first-seen
// order. Events without a turnId belong to the currently open turn.
//
// This text is a DRAFT. It is never the entry's transcript: on stop, the
// existing batch pipeline transcribes the uploaded recording and its
// result is canonical, exactly as before streaming existed.

export class LiveDraft {
  private order: string[] = [];
  private finals = new Map<string, string>();
  private partialKey: string | null = null;
  private partialText = '';
  /** Turns that have produced a partial but no final yet. */
  private openTurns = new Set<string>();
  private anonSeq = 0;

  private keyFor(turnId: string | null | undefined): string {
    if (turnId) return turnId;
    if (this.partialKey) return this.partialKey;
    const key = `turn-${this.anonSeq++}`;
    this.partialKey = key;
    if (!this.order.includes(key)) this.order.push(key);
    return key;
  }

  /** A cumulative partial for the open turn (replaces the previous one). */
  applyPartial(turnId: string | null | undefined, text: string): void {
    const key = this.keyFor(turnId);
    if (!this.order.includes(key)) this.order.push(key);
    if (this.partialKey !== key) {
      this.partialKey = key;
    }
    this.partialText = text;
    this.openTurns.add(key);
  }

  /** The post-processed final for a turn (replaces any partial of it). */
  applyFinal(turnId: string | null | undefined, text: string): void {
    const key = this.keyFor(turnId);
    if (!this.order.includes(key)) this.order.push(key);
    this.finals.set(key, text);
    this.openTurns.delete(key);
    if (this.partialKey === key) {
      this.partialKey = null;
      this.partialText = '';
    }
  }

  /** The current draft: finals in order, plus the open turn's partial. */
  get text(): string {
    const parts: string[] = [];
    for (const key of this.order) {
      const final = this.finals.get(key);
      if (final !== undefined) {
        if (final.trim()) parts.push(final.trim());
      } else if (key === this.partialKey && this.partialText.trim()) {
        parts.push(this.partialText.trim());
      }
    }
    return parts.join(' ');
  }

  /**
   * True while any turn has produced a partial but its post-processed
   * final has not landed. While this is true the draft is NOT
   * settled: an open turn's words can still change or grow when its
   * `speechComplete` lands, so `text` must not be presented as the
   * finished transcript.
   */
  get hasOpenTurn(): boolean {
    return this.openTurns.size > 0;
  }

  /** Finals only, in order — the settled portion of the draft. */
  get settledText(): string {
    const parts: string[] = [];
    for (const key of this.order) {
      const final = this.finals.get(key);
      if (final !== undefined && final.trim()) parts.push(final.trim());
    }
    return parts.join(' ');
  }

  get hasContent(): boolean {
    return this.text.length > 0;
  }

  reset(): void {
    this.order = [];
    this.finals.clear();
    this.partialKey = null;
    this.partialText = '';
    this.openTurns.clear();
    this.anonSeq = 0;
  }
}
