/**
 * The note of the team on the fiche (fiche 20): the text typed and its
 * writes. Every edit moves the revision; an answer is accepted only for the
 * revision it was sent with, so that the answer of an older write never
 * erases a newer local edit, even when it comes back while the person is
 * typing, and even when the newer text goes back to the older one. No React
 * here.
 */
export class NoteDraft {
  private text = '';
  private revision = 0;
  private dirty = false;
  /** The revision of the write on its way: never sent twice. */
  private inFlight: number | null = null;

  /** The text shown. */
  get value(): string {
    return this.text;
  }

  /** A local edit not yet confirmed by an answer of its own revision. */
  get unsaved(): boolean {
    return this.dirty;
  }

  /** The text read from the server: taken only when nothing local waits. Returns whether it was taken. */
  read(text: string): boolean {
    if (this.dirty) return false;
    this.text = text;
    return true;
  }

  /** A keystroke: a new revision. */
  edit(text: string): void {
    this.text = text;
    this.revision += 1;
    this.dirty = true;
  }

  /**
   * What to write now (the text and its revision), or null when nothing
   * changed, or when this very revision is already on its way (a second
   * blur would send it twice, and the double could overwrite a write made
   * in between).
   */
  submit(): { body: string; revision: number } | null {
    if (!this.dirty || this.inFlight === this.revision) return null;
    this.inFlight = this.revision;
    return { body: this.text, revision: this.revision };
  }

  /** A write failed: the same revision may be sent again. */
  failed(revision: number): void {
    if (this.inFlight === revision) this.inFlight = null;
  }

  /**
   * The answer of a write: accepted (the note is saved, the text of the
   * server is shown) only when no edit came after the one it carried.
   */
  saved(revision: number, text: string): boolean {
    if (this.inFlight === revision) this.inFlight = null;
    if (revision !== this.revision) return false;
    this.dirty = false;
    this.text = text;
    return true;
  }
}
