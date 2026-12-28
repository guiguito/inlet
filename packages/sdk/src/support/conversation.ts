import type { SupportClient } from './client.js';
import { isOpened } from './outbox.js';
import type { ConversationSnapshot, RatingInput, SupportImage, SupportResult } from './types.js';

/** Who a conversation was asked for by. The one object of who is there now: signing in changes it in place, leaving replaces it. */
export type Person = { owner: string | null };

/**
 * One conversation, for whoever shows it (SU-162). It holds nothing of it: the client does, and drops
 * it when the person changes. Subscribing is what makes it "shown" (SU-167).
 */
export class SupportConversation {
  readonly #listeners = new Set<() => void>();
  readonly #client: SupportClient;
  #at: string;
  #seenMoves: number;
  #snapshot: ConversationSnapshot | null = null;
  #version = -1;

  /** @internal `client.openConversation` and `client.conversation` make them. */
  constructor(
    client: SupportClient,
    at: string,
    /** @internal */
    readonly person: Person,
  ) {
    this.#client = client;
    this.#at = at;
    // A key of our own means one conversation for ever. An ID of the server may have been left for another
    // earlier, and is asked for by itself now (SU-013).
    this.#seenMoves = isOpened(at) ? client.moves.length : 0;
  }

  /** @internal The conversation it is now: opened, merged into another, or continued by one (SU-013, SU-017). */
  get key(): string {
    const { moves } = this.#client;
    for (; this.#seenMoves < moves.length; this.#seenMoves += 1) {
      const [from, to] = moves[this.#seenMoves]!;
      if (from === this.#at) this.#at = to;
    }
    return this.#at;
  }

  /** @internal */
  get isShown(): boolean {
    return this.#listeners.size > 0;
  }

  getSnapshot(): ConversationSnapshot {
    if (this.#snapshot && this.#version === this.#client.version) return this.#snapshot;
    this.#version = this.#client.version;
    return (this.#snapshot = unchanged(this.#snapshot, this.#client.view(this)));
  }

  subscribe(listener: () => void): () => void {
    // Its own function: the same listener may subscribe twice.
    const own = () => listener();
    this.#listeners.add(own);
    this.#client.show(this);
    return () => {
      if (this.#listeners.delete(own)) this.#client.show(this);
    };
  }

  send(input: { text: string }): void {
    this.#client.send(this, input?.text);
  }

  /** Uploads it now, for the next message. Returns the ID it has in the snapshot. */
  addImage(image: SupportImage): string {
    return this.#client.addImage(this, image);
  }

  /**
   * SU-081: an image or another file of an entry shown here, by the ID in its `attachments`. Its bytes need the proof of who is there, so
   * no `<img>` can ask for them by an address. Asked for at each call, and held nowhere: keep what you show. Rejects with a
   * `SupportError`.
   */
  loadImage(attachmentId: string): Promise<Blob> {
    return this.#client.loadImage(this, attachmentId);
  }

  removeImage(id: string): void {
    this.#client.removeImage(this, id);
  }

  /** Takes a failed message away. To send it again, send its text again. One that is still being sent stays. */
  discard(messageId: string): void {
    this.#client.discard(this, messageId);
  }

  markRead(): void {
    this.#client.markRead(this);
  }

  /**
   * SU-125: whether the solution that the snapshot asks about (`canRate`) helped. A No opens the conversation again. Asked once and never kept for later:
   * say so to the person when it is not `ok`, and let them press again, which is harmless. It never rejects.
   */
  rate(input: RatingInput): Promise<SupportResult> {
    return this.#client.rate(this, input);
  }

  /** No longer shown, and its images that were not sent are taken back. What was sent still leaves. */
  release(): void {
    this.#listeners.clear();
    this.#client.show(this);
    for (const { id } of this.getSnapshot().images) this.removeImage(id);
  }

  /** @internal */
  notify(): void {
    notifyAll(this.#listeners);
  }
}

/** The earlier snapshot when it says the same: `useSyncExternalStore` compares by identity. */
export const unchanged = <T>(earlier: T | null, next: T): T => (earlier !== null && JSON.stringify(earlier) === JSON.stringify(next) ? earlier : next);

export function notifyAll(listeners: Iterable<() => void>): void {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      // SU-168: a listener's failure is the application's, and stops nobody else's.
    }
  }
}
