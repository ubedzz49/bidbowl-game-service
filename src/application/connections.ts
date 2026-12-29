import type { Connection, ServerMessage } from './ports.js';

/** The observers of one game: at most one connection per seat. */
export class ConnectionRegistry {
  private readonly bySeat = new Map<number, Connection>();

  /** Returns the connection this one replaces, if any. */
  attach(connection: Connection): Connection | undefined {
    const previous = this.bySeat.get(connection.seat);
    this.bySeat.set(connection.seat, connection);
    return previous === connection ? undefined : previous;
  }

  /** False when the connection had already been replaced. */
  detach(connection: Connection): boolean {
    return this.bySeat.get(connection.seat) === connection && this.bySeat.delete(connection.seat);
  }

  /** Takes one seat's connection out, so the caller can close it for good. */
  remove(seat: number): Connection | undefined {
    const connection = this.bySeat.get(seat);
    this.bySeat.delete(seat);
    return connection;
  }

  isOnline(seat: number): boolean {
    return this.bySeat.has(seat);
  }

  online(): number[] {
    return [...this.bySeat.keys()].sort((a, b) => a - b);
  }

  notify(message: (seat: number) => ServerMessage): void {
    for (const [seat, connection] of this.bySeat) connection.send(message(seat));
  }

  closeAll(reason: string): void {
    for (const connection of this.bySeat.values()) connection.close(reason);
    this.bySeat.clear();
  }
}
