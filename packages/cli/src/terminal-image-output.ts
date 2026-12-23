const ESC = "\u001b";
const ST = `${ESC}\\`;
const BEL = "\u0007";
const KITTY_CHUNK_SIZE = 4096;
const ITERM_MULTIPART_CHUNK_SIZE = 700_000;
/**
 * Fallback cell pixel size when the host did not report one. The aspect is 1:2, matching the
 * text-path half-block assumption; a reported cell size overrides it for both cropping and the
 * Kitty placement bounds.
 */
const DEFAULT_CELL_PIXEL_WIDTH = 9;
const DEFAULT_CELL_PIXEL_HEIGHT = 18;

export interface TerminalImagePlacement {
  protocol: "kitty" | "iterm2";
  imageId: number;
  version: string;
  data: Uint8Array;
  x: number;
  y: number;
  columns: number;
  rows: number;
  aspectRatio: number;
  /** Reported terminal cell width in pixels; omitted uses the 1:2 fallback. */
  cellPixelWidth?: number;
  /** Reported terminal cell height in pixels; omitted uses the 1:2 fallback. */
  cellPixelHeight?: number;
}

export function encodeTerminalImageFrame(
  next: TerminalImagePlacement | null,
  previous: TerminalImagePlacement | null
): string {
  if (!next && !previous) return "";
  if (!next) return clearPlacement(previous!);

  const prefix = clearPlacement(previous);
  return `${prefix}${next.protocol === "kitty" ? drawKitty(next) : drawIterm(next)}`;
}

function clearPlacement(placement: TerminalImagePlacement | null): string {
  if (!placement) return "";
  return placement.protocol === "kitty" ? clearKitty(placement) : clearIterm(placement);
}

function clearKitty(placement: TerminalImagePlacement | null): string {
  if (!placement || placement.protocol !== "kitty") return "";
  return `${ESC}_Ga=d,d=I,i=${placement.imageId},q=2${ST}`;
}

function clearIterm(placement: TerminalImagePlacement | null): string {
  if (!placement || placement.protocol !== "iterm2") return "";
  const rows = Array.from(
    { length: placement.rows },
    (_, row) => `${ESC}[${placement.y + row + 1};${placement.x + 1}H${ESC}[${placement.columns}X`
  );
  return `${ESC}[s${rows.join("")}${ESC}[u`;
}

function drawKitty(placement: TerminalImagePlacement): string {
  const base64 = encodeBase64(placement.data);
  const chunks = splitKittyChunks(base64);
  const size = kittyCellSize(placement);
  const frames = chunks.map((chunk, index) => {
    const action = index === 0 ? `a=T,f=100,i=${placement.imageId},C=1,q=2,${size}` : "q=2";
    const more = index < chunks.length - 1 ? 1 : 0;
    return `${ESC}_G${action},m=${more};${chunk}${ST}`;
  });
  return `${ESC}[s${ESC}[${placement.y + 1};${placement.x + 1}H${frames.join("")}${ESC}[u`;
}

/**
 * Kitty placement size constrained to BOTH the column and row budget.
 *
 * The choice of `c` / `r` is computed from the terminal cell's physical pixels so the fitted image
 * keeps its source aspect inside the measured cell box. Specifying both (the protocol's `c=…,r=…`)
 * caps each dimension explicitly: a wide image used to send only `c=columns` and let Kitty derive
 * the rows, which overflowed the pane whenever the real cell aspect disagreed with the old
 * hardcoded 9:20. Both values are clamped into `[1, columns] × [1, rows]`.
 */
function kittyCellSize(placement: TerminalImagePlacement): string {
  const maxCols = Math.max(1, Math.floor(placement.columns));
  const maxRows = Math.max(1, Math.floor(placement.rows));
  const cellWidth = positiveFinite(placement.cellPixelWidth) ?? DEFAULT_CELL_PIXEL_WIDTH;
  const cellHeight = positiveFinite(placement.cellPixelHeight) ?? DEFAULT_CELL_PIXEL_HEIGHT;
  const imageAspect = positiveFinite(placement.aspectRatio) ?? maxCols / maxRows;
  const viewportAspect = (maxCols * cellWidth) / (maxRows * cellHeight);
  let cols = maxCols;
  let rows = maxRows;
  if (imageAspect >= viewportAspect) {
    rows = Math.min(maxRows, Math.max(1, Math.round((maxCols * cellWidth) / (cellHeight * imageAspect))));
  } else {
    cols = Math.min(maxCols, Math.max(1, Math.round((maxRows * cellHeight * imageAspect) / cellWidth)));
  }
  return `c=${cols},r=${rows}`;
}

function positiveFinite(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
}

function drawIterm(placement: TerminalImagePlacement): string {
  const base64 = encodeBase64(placement.data);
  const dimensions = `inline=1;width=${placement.columns};height=${placement.rows};preserveAspectRatio=1`;
  if (base64.length <= ITERM_MULTIPART_CHUNK_SIZE) {
    return `${ESC}[s${ESC}[${placement.y + 1};${placement.x + 1}H${ESC}]1337;File=${dimensions}:${base64}${BEL}${ESC}[u`;
  }
  const chunks = splitItermChunks(base64);
  const parts = chunks.map((chunk) => `${ESC}]1337;FilePart=${chunk}${BEL}`).join("");
  return `${ESC}[s${ESC}[${placement.y + 1};${placement.x + 1}H${ESC}]1337;MultipartFile=${dimensions};size=${placement.data.byteLength}${BEL}${parts}${ESC}]1337;FileEnd${BEL}${ESC}[u`;
}

function splitItermChunks(base64: string): string[] {
  const chunks: string[] = [];
  for (let offset = 0; offset < base64.length; offset += ITERM_MULTIPART_CHUNK_SIZE) {
    chunks.push(base64.slice(offset, offset + ITERM_MULTIPART_CHUNK_SIZE));
  }
  return chunks;
}

function encodeBase64(data: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < data.length; offset += 8192) {
    const slice = data.subarray(offset, Math.min(data.length, offset + 8192));
    binary += String.fromCharCode(...slice);
  }
  return Buffer.from(binary, "binary").toString("base64");
}

function splitKittyChunks(base64: string): string[] {
  const chunks: string[] = [];
  for (let offset = 0; offset < base64.length; offset += KITTY_CHUNK_SIZE) {
    const end = Math.min(base64.length, offset + KITTY_CHUNK_SIZE);
    chunks.push(base64.slice(offset, end));
  }
  return chunks.length > 0 ? chunks : [""];
}
