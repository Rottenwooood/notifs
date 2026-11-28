import type { EndpointSpec } from '@notify-hub/contracts';

export type EndpointChange =
  | { kind: 'put'; spec: EndpointSpec }
  | { kind: 'resume' | 'remove'; endpoint: string };
export type HubChange = EndpointChange | { kind: 'identity'; identity: string };

/** Each endpoint has one consumer, so at most one wait is registered here. */
export class EndpointWake {
  version = 0;
  private waiter?: () => void;

  notify(): void {
    this.version++;
    this.waiter?.();
  }

  wait(version: number, signal: AbortSignal, delay?: number): Promise<void> {
    if (signal.aborted || version !== this.version) return Promise.resolve();
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        this.waiter = undefined;
        resolve();
      };
      const timer = delay === undefined ? undefined : setTimeout(done, delay);
      this.waiter = done;
      signal.addEventListener('abort', done, { once: true });
    });
  }
}
