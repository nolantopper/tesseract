import { randomUUID } from 'node:crypto';

type Call = { id: string; name: string; arguments: unknown };
type Panel = { artifactId?: string; opened: number; seen: number; queue: Call[] };

// A panel polls about once a second.
const livePanel = 5 * 1000;
export const panelCallTimeout = 60 * 1000;
const panelOpenWait = 10 * 1000;

// Carries tool calls from the chat to an open panel, which runs them and reports back.
export class PanelCalls {
  private readonly panels = new Map<string, Panel>();
  private readonly waiting = new Map<string, (value: unknown) => void>();
  private opened = 0;

  poll(panelId: string, artifactId?: string, result?: { id: string; value?: unknown }) {
    const now = Date.now();
    for (const [id, panel] of this.panels) if (now - panel.seen > livePanel) this.panels.delete(id);
    let panel = this.panels.get(panelId);
    if (!panel) {
      if (this.panels.size >= 64) throw new Error('Too many open panels. Close a panel and retry.');
      panel = { opened: ++this.opened, seen: now, queue: [] };
      this.panels.set(panelId, panel);
    }
    panel.seen = now;
    panel.artifactId = artifactId;
    if (result) this.waiting.get(result.id)?.(result.value ?? null);
    return { call: panel.queue.shift() ?? null };
  }

  // Several panels can show one file. The newest is the one the chat just opened.
  private find(artifactId?: string) {
    const now = Date.now();
    return [...this.panels.values()]
      .filter(
        (candidate) =>
          now - candidate.seen <= livePanel &&
          (artifactId === undefined || candidate.artifactId === artifactId),
      )
      .sort((a, b) => b.opened - a.opened)[0];
  }

  async call(name: string, args: unknown, artifactId?: string, signal?: AbortSignal) {
    // A panel the chat opened a moment ago is still loading and has not polled yet.
    const deadline = Date.now() + panelOpenWait;
    let panel = this.find(artifactId);
    while (!panel) {
      if (Date.now() > deadline)
        throw new Error(
          artifactId
            ? 'No open Tesseract panel shows this file. Open it with artifact_open.'
            : 'No Tesseract panel is open. Open a file with artifact_open.',
        );
      await new Promise((resolve) => setTimeout(resolve, 250));
      signal?.throwIfAborted();
      panel = this.find(artifactId);
    }
    const target = panel;
    const call = { id: randomUUID(), name, arguments: args };
    target.queue.push(call);
    return new Promise<unknown>((resolve, reject) => {
      const stop = (message: string) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', canceled);
        this.waiting.delete(call.id);
        target.queue = target.queue.filter((queued) => queued !== call);
        reject(new Error(message));
      };
      const canceled = () => stop('The panel tool call was canceled.');
      const timer = setTimeout(
        () => stop('The Tesseract panel did not answer in time.'),
        panelCallTimeout,
      );
      signal?.addEventListener('abort', canceled, { once: true });
      this.waiting.set(call.id, (value) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', canceled);
        this.waiting.delete(call.id);
        resolve(value);
      });
    });
  }
}
