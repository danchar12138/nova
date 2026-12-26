"""Pack local Model2Vec F32 weights and Unigram data for Nova's offline API search."""
import argparse
from array import array
import hashlib
import json
from pathlib import Path
import re
import struct
import sys


def pack(folder, output):
    if sys.byteorder != 'little':
        raise ValueError('NVEC1Q8 requires a little-endian build host')
    tokenizer = json.loads((folder / 'tokenizer.json').read_bytes())['model']
    if tokenizer['type'] != 'Unigram':
        raise ValueError('expected a Unigram vocabulary')
    tokens = tokenizer['vocab']
    with (folder / 'model.safetensors').open('rb') as source:
        length, = struct.unpack('<Q', source.read(8))
        info = json.loads(source.read(length))['embeddings']
        count, dim = info['shape']
        start, end = info['data_offsets']
        if (info['dtype'] != 'F32' or count != len(tokens) or end - start != count * dim * 4 or
                dim % 4 or not 0 < dim <= 4096):
            raise ValueError('inconsistent F32 embedding table')
        source.seek(8 + length + start)
        vocabulary, scores, scales = [], array('f'), array('f')
        with output.open('xb') as target:
            target.write(b'NVEC1Q8\0' + struct.pack('<II', 0, dim))
            for text, score in tokens:
                row = array('f')
                row.fromfile(source, dim)
                if not re.fullmatch('[▁a-z0-9一-鿿]+', text):
                    continue
                vocabulary.append(text)
                scores.append(score)
                scales.append(max(map(abs, row)) / 127)
                scale = scales[-1] or 1.0
                # Round division to float32 before ties-to-even integer quantization.
                quantized = array('f', (x / scale for x in row))
                array('b', map(round, quantized)).tofile(target)
            scales.tofile(target)
            scores.tofile(target)
            target.write('\n'.join(vocabulary).encode('utf-8'))
            target.seek(8)
            target.write(struct.pack('<I', len(vocabulary)))
    return hashlib.sha256(output.read_bytes()).hexdigest()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('folder', type=Path, help='directory with tokenizer.json and model.safetensors')
    parser.add_argument('output', type=Path, help='new .nvec file for NOVA_API_MODEL')
    args = parser.parse_args()
    print(pack(args.folder, args.output))
