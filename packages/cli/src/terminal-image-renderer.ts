import { encodeTerminalImageFrame } from "./terminal-image-output.js";
import { createTerminalRenderStream } from "./terminal-render-stream.js";

import type { TerminalImagePlacement } from "./terminal-image-output.js";
import type { TerminalRenderLease } from "./terminal-render-lease.js";
import type { NativeTerminalImageSurface } from "@codent/app";

/** Own the host's terminal placement, independently of app geometry revisions. */
export class TerminalImageRenderer {
  private active: TerminalImagePlacement | null = null;
  private revision = 0;
  private invalidated = false;

  constructor(
    private readonly surface: NativeTerminalImageSurface,
    private readonly stdout: NodeJS.WriteStream
  ) {
    surface.subscribe(() => {
      const snapshot = surface.getSnapshot();
      const current = this.active;
      if (!current) return;
      if (
        !snapshot.frame ||
        snapshot.protocol !== current.protocol ||
        snapshot.frame.version !== current.version ||
        snapshot.frame.x !== current.x ||
        snapshot.frame.y !== current.y ||
        snapshot.frame.width !== current.columns ||
        snapshot.frame.height !== current.rows ||
        snapshot.cellPixelWidth !== (current.cellPixelWidth ?? null) ||
        snapshot.cellPixelHeight !== (current.cellPixelHeight ?? null)
      ) {
        // Keep component-driven iTerm2 cleanup before the next text frame; it uses ECH.
        this.clear();
      }
    });
  }

  /** Observe renderer-only output as well as ordinary Ink frames, scoped to one mount. */
  bind(lease: TerminalRenderLease, onRender: (isCurrent: () => boolean) => void) {
    let rendererWrite = false;
    const painted = lease.bind((isCurrent) => {
      if (rendererWrite) {
        // iTerm2 ECH is unsafe after text paint. Preserve its existing callback path.
        if (this.surface.getSnapshot().protocol !== "kitty") return;
        this.invalidated = true;
        this.paint(isCurrent);
      } else {
        onRender(isCurrent);
      }
    });
    const stdout = createTerminalRenderStream(this.stdout, () => {
      rendererWrite = true;
      try {
        painted();
      } finally {
        rendererWrite = false;
      }
    });
    return { stdout, onRender: painted };
  }

  clear(): void {
    if (!this.active) return;
    try {
      const output = encodeTerminalImageFrame(null, this.active);
      if (output) this.stdout.write(output);
    } catch {
      // The terminal may already be closed; cleanup remains best-effort.
    }
    this.active = null;
  }

  paint(isCurrent: () => boolean): void {
    if (this.surface.getSnapshot().protocol === "kitty") this.surface.refreshPlacement();
    const snapshot = this.surface.getSnapshot();
    if (!this.invalidated && snapshot.revision <= this.revision) return;
    this.invalidated = false;
    this.revision = snapshot.revision;
    const frame = snapshot.frame;
    const next: TerminalImagePlacement | null =
      frame && snapshot.protocol
        ? {
            protocol: snapshot.protocol,
            imageId: 1,
            version: frame.version,
            data: frame.data,
            x: frame.x,
            y: frame.y,
            columns: frame.width,
            rows: frame.height,
            aspectRatio: frame.aspectRatio,
            cellPixelWidth: snapshot.cellPixelWidth ?? undefined,
            cellPixelHeight: snapshot.cellPixelHeight ?? undefined,
          }
        : null;
    const output = encodeTerminalImageFrame(next, this.active);
    if (!output) return;
    try {
      this.stdout.write(output, (error) => {
        if (isCurrent() && error && this.active === next) {
          this.active = null;
          this.surface.setProtocol(null);
        }
      });
      this.active = next;
    } catch {
      this.active = null;
      this.surface.setProtocol(null);
    }
  }
}
