/**
 * Turns on the browser page. A batch of steps (a flow) has the page to
 * itself: two flows at once would fill the same form, and each submit the
 * other's text. Nothing waits for its turn — a call that had to wait would
 * act on whatever the page has become by then (another record, another
 * screen), past its own time: a batch sent while the page is in use, and a
 * single call sent while a batch runs, are refused at once, with nothing
 * done. Single calls run side by side, as before (waiting for an element
 * while clicking what brings it up).
 */
export class PageTurns {
  private singles = 0;
  private batchRunning = false;

  /** Whether a batch is running. */
  get busy(): boolean {
    return this.batchRunning;
  }

  /** Run a batch, unless the page is in use (a batch, or single calls acting on it): `refused` then gives its answer, at once. */
  async batch<T>(run: () => Promise<T>, refused: () => T): Promise<T> {
    if (this.batchRunning || this.singles > 0) return refused();
    this.batchRunning = true;
    try {
      return await run();
    } finally {
      this.batchRunning = false;
    }
  }

  /** Run a single call, unless a batch is running: `refused` then gives its answer, at once. */
  async single<T>(run: () => Promise<T>, refused: () => T): Promise<T> {
    if (this.batchRunning) return refused();
    this.singles++;
    try {
      return await run();
    } finally {
      this.singles--;
    }
  }
}
