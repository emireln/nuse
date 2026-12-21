"""Render the Nuse geometric mark to PNG and ICO using the Python standard library."""
from pathlib import Path
import struct
import zlib

ROOT = Path(__file__).resolve().parents[1] / "src-tauri" / "icons"
ROOT.mkdir(parents=True, exist_ok=True)
POLYGON = [(16,46),(16,18),(24,18),(40,35),(40,18),(48,18),(48,46),(40,46),(24,29),(24,46)]

def inside(x, y):
    crossed = False
    for (ax, ay), (bx, by) in zip(POLYGON, POLYGON[1:] + POLYGON[:1]):
        if (ay > y) != (by > y) and x < (bx-ax)*(y-ay)/(by-ay)+ax:
            crossed = not crossed
    return crossed

def sample(x, y):
    dx = max(14-x, x-50, 0)
    dy = max(14-y, y-50, 0)
    if dx*dx + dy*dy > 14*14:
        return (0,0,0,0)
    return (21,37,31,255) if inside(x,y) else (164,223,201,255)

def png(size):
    def block(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    pixels = bytearray()
    for y in range(size):
        pixels.append(0)
        for x in range(size):
            points = [sample((x+sx)*64/size, (y+sy)*64/size) for sx in (.25,.75) for sy in (.25,.75)]
            opaque = [point for point in points if point[3]]
            pixels.extend([round(sum(p[channel] for p in opaque)/len(opaque)) if opaque else 0 for channel in range(3)])
            pixels.append(round(len(opaque)*255/4))
    return (b"\x89PNG\r\n\x1a\n" + block(b"IHDR", struct.pack(">IIBBBBB",size,size,8,6,0,0,0))
            + block(b"IDAT", zlib.compress(pixels, 9)) + block(b"IEND", b""))

image = png(256)
(ROOT / "icon.png").write_bytes(image)
(ROOT / "icon.ico").write_bytes(struct.pack("<HHHBBBBHHII", 0,1,1,0,0,0,0,1,32,len(image),22) + image)
