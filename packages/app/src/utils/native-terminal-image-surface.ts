export type NativeTerminalImageProtocol = "kitty" | "iterm2" | null;

export interface NativeTerminalImageFrame {
  version: string;
  data: Uint8Array;
  x: number;
  y: number;
  width: number;
  height: number;
  /** Source/crop aspect ratio (pixel width divided by pixel height). */
  aspectRatio: number;
}
export interface NativeTerminalImageSnapshot {
  protocol: NativeTerminalImageProtocol;
  frame: NativeTerminalImageFrame | null;
  /** Reported cell pixel size; null means the UI uses the 1:2 fallback. */
  cellPixelWidth: number | null;
  cellPixelHeight: number | null;
  revision: number;
}

/** Shared app-to-host surface for native image placement after a text frame is committed. */
export class NativeTerminalImageSurface {
  private snapshot: NativeTerminalImageSnapshot = {
    protocol: null,
    frame: null,
    cellPixelWidth: null,
    cellPixelHeight: null,
    revision: 0,
  };
  private readonly listeners = new Set<() => void>();
  private placeFrame: (() => void) | null = null;

  getSnapshot = (): NativeTerminalImageSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /**
   * Register the active preview's layout reader. A sibling can move the viewport without
   * re-rendering that preview; the host must refresh placement after layout on every painted frame.
   */
  registerPlacement(place: () => void): () => void {
    this.placeFrame = place;
    return () => {
      if (this.placeFrame === place) this.placeFrame = null;
    };
  }

  /** Called by the host before reading the image snapshot for the just-painted text frame. */
  refreshPlacement(): void {
    this.placeFrame?.();
  }

  setProtocol(protocol: NativeTerminalImageProtocol): void {
    if (this.snapshot.protocol === protocol) return;
    this.snapshot = { ...this.snapshot, protocol, revision: this.snapshot.revision + 1 };
    this.notify();
  }

  setCellPixelSize(width: number | null, height: number | null): void {
    const nextWidth = positiveFinite(width);
    const nextHeight = positiveFinite(height);
    const normalizedWidth = nextWidth !== null && nextHeight !== null ? nextWidth : null;
    const normalizedHeight = nextWidth !== null && nextHeight !== null ? nextHeight : null;
    if (this.snapshot.cellPixelWidth === normalizedWidth && this.snapshot.cellPixelHeight === normalizedHeight) {
      return;
    }
    this.snapshot = {
      ...this.snapshot,
      cellPixelWidth: normalizedWidth,
      cellPixelHeight: normalizedHeight,
      revision: this.snapshot.revision + 1,
    };
    this.notify();
  }

  setFrame(frame: NativeTerminalImageFrame | null): void {
    if (sameFrame(this.snapshot.frame, frame)) return;
    this.snapshot = { ...this.snapshot, frame, revision: this.snapshot.revision + 1 };
    this.notify();
  }

  clear(): void {
    this.setFrame(null);
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}

function positiveFinite(value: number | null): number | null {
  return value !== null && Number.isFinite(value) && value > 0 ? value : null;
}

function sameFrame(previous: NativeTerminalImageFrame | null, next: NativeTerminalImageFrame | null): boolean {
  return (
    previous === next ||
    (previous !== null &&
      next !== null &&
      previous.version === next.version &&
      previous.data === next.data &&
      previous.x === next.x &&
      previous.y === next.y &&
      previous.width === next.width &&
      previous.height === next.height &&
      previous.aspectRatio === next.aspectRatio)
  );
}
