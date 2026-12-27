"""Regenerate Nova branding on Windows with Python and Edge. Run from any directory, optionally with --check."""
import argparse
import base64
import json
import os
from pathlib import Path
import re
import shutil
import struct
import subprocess
import tempfile
import zlib

ROOT = Path(__file__).resolve().parents[1]
MARK = 'M0 112V0h22l79 112h-34l-39-57v57zm49-112h34l22 32V0h27v112h-20z'
ICE = ('#92fff0', '#77a4ff')
INK = ('#090f1c', '#172247')
SIZES = (16, 20, 24, 32, 40, 48, 64, 96, 128, 256)


def artwork(width, height, radius, content):
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="{width}" height="{height}" role="img" aria-label="Nova — AI-Native Game Engine for Windows x64">
  <defs>
    <linearGradient id="sky" x2="1" y2="0.3"><stop stop-color="{INK[0]}"/><stop offset="1" stop-color="{INK[1]}"/></linearGradient>
    <linearGradient id="ice" x2="0.8" y2="1"><stop stop-color="{ICE[0]}"/><stop offset="1" stop-color="{ICE[1]}"/></linearGradient>
    <clipPath id="corners"><rect width="{width}" height="{height}" rx="{radius}"/></clipPath>
  </defs>
  <g clip-path="url(#corners)">
    <rect width="{width}" height="{height}" fill="url(#sky)"/>
{content}
  </g>
</svg>
'''


def banner(social=False):
    layout = (1280, 640, 0) if social else (1200, 336, 18)
    origin = '84 192' if social else '66 53'
    orbit = 'translate(1035 317) rotate(-28) scale(1.48 1.07)' if social else 'translate(929 168) rotate(-28) scale(1.17 .73)'
    rings = '\n'.join(f'      <ellipse rx="263" ry="{36+2*i}" transform="rotate({i*4.5:g})" stroke="rgb({90+i*3},{241-i*3},255)"/>'
                      for i in range(41))
    return artwork(*layout, f'''    <g transform="{orbit}" fill="none" stroke-width="1.6" opacity=".78">
{rings}
    </g>
    <g transform="translate({origin})" font-family="Segoe UI,Arial,sans-serif">
      <path fill="url(#ice)" d="{MARK}"/>
      <text x="158" y="112" font-size="156" font-weight="700" letter-spacing="-7" fill="#f4f8ff">Nova</text>
      <text x="-2" y="{198 if social else 184}" font-size="46" font-weight="600" letter-spacing="-1"><tspan fill="#87ebf8">AI-Native</tspan><tspan fill="#ecf2ff"> Game Engine</tspan></text>
      <text x="1" y="{258 if social else 235}" font-size="23" letter-spacing="1.1" fill="#b4c9e3">Windows x64 · Direct3D 12 · TypeScript</text>
    </g>''')


def compact_png(image):
    # Canvas favours encoding speed. Recompress only its IDAT stream, preserving every pixel.
    other = bytearray(image[:8])
    stream = bytearray()
    pos = 8
    while pos < len(image):
        length, kind = struct.unpack_from('>I4s', image, pos)
        chunk = image[pos:pos + length + 12]
        if kind == b'IDAT':
            stream.extend(chunk[8:-4])
        else:
            if kind == b'IEND':
                data = b'IDAT' + zlib.compress(zlib.decompress(stream), 9)
                other.extend(struct.pack('>I', len(data) - 4) + data + struct.pack('>I', zlib.crc32(data)))
            other.extend(chunk)
        pos += length + 12
    return bytes(other)


def rasterize():
    # Render from local SVG in a disposable browser profile. No package install or network assets.
    edge = shutil.which('msedge') or Path(os.environ['ProgramFiles(x86)']) / 'Microsoft/Edge/Application/msedge.exe'
    icon = artwork(256, 256, 55, f'    <path fill="url(#ice)" transform="translate(29 44) scale(1.5)" d="{MARK}"/>')
    page = '''<!doctype html><meta charset="utf-8"><pre></pre><script>
    async function draw(svg, sizes) {
      const image = new Image();
      image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
      await image.decode();
      return sizes.map(size => {
        const c = document.createElement('canvas');
        c.width = size || image.width;
        c.height = size || image.height;
        c.getContext('2d').drawImage(image, 0, 0, c.width, c.height);
        return c.toDataURL().split(',')[1];
      });
    }
    Promise.all([draw(SOCIAL, [0]), draw(ICON, SIZES)]).then(parts => {
      document.querySelector('pre').textContent = JSON.stringify(parts.flat());
    });</script>'''
    with tempfile.TemporaryDirectory(prefix='nova-brand-') as folder:
        html = Path(folder) / 'render.html'
        html.write_text(page.replace('SOCIAL', json.dumps(banner(True))).replace('ICON', json.dumps(icon))
                        .replace('SIZES', json.dumps(SIZES)), encoding='utf-8')
        output = subprocess.check_output([edge, '--headless', '--disable-gpu', '--log-level=3', '--no-first-run', '--dump-dom',
                                          '--virtual-time-budget=3000', f'--user-data-dir={folder}/profile', html.as_uri()],
                                         stderr=subprocess.PIPE, timeout=45, creationflags=subprocess.CREATE_NO_WINDOW)
    rendered = re.search(rb'<pre>(\[.*?\])</pre>', output)
    if not rendered:
        raise RuntimeError('Edge did not render the local SVG')
    cover, *images = [compact_png(base64.b64decode(data, validate=True)) for data in json.loads(rendered[1])]
    if len(images) != len(SIZES) or struct.unpack_from('>II', cover, 16) != (1280, 640):
        raise ValueError('Missing or invalid image')
    # ICONDIR and one ICONDIRENTRY per PNG. Windows represents 256 pixels with a zero byte.
    header = struct.pack('<HHH', 0, 1, len(images))
    offset = len(header) + 16 * len(images)
    for size, data in zip(SIZES, images):
        if struct.unpack_from('>II', data, 16) != (size, size):
            raise ValueError(f'Wrong icon size for {size}')
        header += struct.pack('<BBBBHHII', size % 256, size % 256, 0, 0, 1, 32, len(data), offset)
        offset += len(data)
    return cover, header + b''.join(images)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true', help='compare files without updating them')
    check = parser.parse_args().check
    cover, icon = rasterize()
    for name, data in {'.github/assets/nova.svg': banner().encode(), '.github/assets/social.png': cover,
                       'native/app/nova.ico': icon}.items():
        path = ROOT / name
        if path.exists() and path.read_bytes() == data:
            continue
        if check:
            raise SystemExit(f'Regenerate {name} with this browser and font installation')
        path.write_bytes(data)
        print(name)


if __name__ == '__main__':
    main()
