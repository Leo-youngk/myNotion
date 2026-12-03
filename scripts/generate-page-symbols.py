"""Generate the curated local subset from @phosphor-icons/core@2.1.1 (MIT).
Run npm pack @phosphor-icons/core@2.1.1 --pack-destination /tmp, then pass its tgz here.
"""
from pathlib import Path
import json, re, sys, tarfile, xml.etree.ElementTree as ET
root = Path(__file__).resolve().parent.parent
ids = re.findall(r"\['([a-z-]+)', '[^']+'\]", (root / 'src/lib/pageSymbols.ts').read_text())
assert len(ids) == len(set(ids)) == 36
allowed = {'path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'ellipse', 'g'}
def node(element):
    tag = element.tag.rsplit('}', 1)[-1]
    assert tag in allowed, tag
    attrs = {}
    for name, value in element.attrib.items():
        assert not name.lower().startswith('on') and name not in {'href', 'style'}, name
        attrs[re.sub(r'-([a-z])', lambda m: m[1].upper(), name)] = value
    result = {'tag': tag, 'attrs': attrs}
    if len(element): result['children'] = [node(child) for child in element]
    return result
with tarfile.open(sys.argv[1]) as package:
    artwork = {}
    for name in ids:
        svg = ET.fromstring(package.extractfile('package/assets/duotone/' + name + '-duotone.svg').read())
        assert svg.attrib['viewBox'] == '0 0 256 256'
        artwork[name] = [node(child) for child in svg]
    output = ('// Generated from Phosphor Icons core 2.1.1 (MIT); see pageSymbolArtwork.LICENSE.\n'
              '// Source: https://github.com/phosphor-icons/core ; regenerate with scripts/generate-page-symbols.py.\n'
              'export interface SymbolSvgNode { tag: string; attrs: Record<string, string>; children?: SymbolSvgNode[] }\n'
              'export const PAGE_SYMBOL_ARTWORK: Record<string, SymbolSvgNode[]> = ' + json.dumps(artwork, separators=(',', ':')) + ';\n')
    (root / 'src/lib/pageSymbolArtwork.ts').write_text(output)
    (root / 'src/lib/pageSymbolArtwork.LICENSE').write_text(package.extractfile('package/LICENSE').read().decode().replace('\r\n', '\n'))
print('Generated', len(artwork), 'local Phosphor icons;', len(output.encode()), 'source bytes')
