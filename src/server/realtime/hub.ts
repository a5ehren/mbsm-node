export type RealtimeEvent =
  | { type: "server:status"; serverId: string; status: string; containerId?: string }
  | { type: "server:health"; serverId: string; health: string; containerId?: string }
  | { type: "server:players"; serverId: string; players: unknown }
  | { type: "server:updated"; serverId: string };

type Subscriber = (event: RealtimeEvent) => void;

export class RealtimeHub {
  private readonly subscribers = new Set<Subscriber>();

  subscribe(fn: Subscriber): () => void {
    this.subscribers.add(fn);
    return () => {
      this.subscribers.delete(fn);
    };
  }

  publish(event: RealtimeEvent): void {
    for (const subscriber of this.subscribers) {
      subscriber(event);
    }
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }
}
