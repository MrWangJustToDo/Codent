const ESC = "\u001b";
const ST = `${ESC}\\`;
const BEL = "\u0007";
const KITTY_CHUNK_SIZE = 4096;
const ITERM_MULTIPART_CHUNK_SIZE = 700_000;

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
  const frames = chunks.map((chunk, index) => {
    const viewportAspect = (placement.columns * 9) / (placement.rows * 20);
    const size = placement.aspectRatio >= viewportAspect ? `c=${placement.columns}` : `r=${placement.rows}`;
    const action = index === 0 ? `a=T,f=100,i=${placement.imageId},C=1,q=2,${size}` : "q=2";
    const more = index < chunks.length - 1 ? 1 : 0;
    return `${ESC}_G${action},m=${more};${chunk}${ST}`;
  });
  return `${ESC}[s${ESC}[${placement.y + 1};${placement.x + 1}H${frames.join("")}${ESC}[u`;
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
