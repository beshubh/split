"""
Builds the self-hosted font: JetBrains Mono, subset to the characters the app uses.
JetBrains Mono has no rupee sign, so U+20B9 is copied in from Noto Sans Mono
(both OFL 1.1, both 600/1000 advance). The result is renamed "split mono".

  python scripts/build-font.py <JetBrainsMono-X.ttf> <NotoSansMono-X.ttf> <out.woff2>
"""
import sys
from fontTools.ttLib import TTFont
from fontTools.subset import Subsetter, Options
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.pens.transformPen import TransformPen

TEXT = (
    "".join(chr(c) for c in range(0x20, 0x7F))
    + "\u00a0₹€£¥·×±…–—←→↑↓✓●○▸▾█░▒─│┌┐└┘├┤┬┴┼"
)

src, donor_path, out = sys.argv[1:4]
font = TTFont(src)
donor = TTFont(donor_path)

RUPEE = 0x20B9
dname = donor.getBestCmap()[RUPEE]
scale = font["head"].unitsPerEm / donor["head"].unitsPerEm
pen = TTGlyphPen(None)
donor.getGlyphSet()[dname].draw(TransformPen(pen, (scale, 0, 0, scale, 0, 0)))
glyph = pen.glyph()
name = "uni20B9"
font["glyf"][name] = glyph  # also appends to the glyph order
if name not in font.getGlyphOrder():
    font.setGlyphOrder(font.getGlyphOrder() + [name])
adv = font["hmtx"]["space"][0]
glyph.recalcBounds(font["glyf"])
font["hmtx"][name] = (adv, getattr(glyph, "xMin", 0))
for table in font["cmap"].tables:
    if table.isUnicode():
        table.cmap[RUPEE] = name
if "post" in font and hasattr(font["post"], "extraNames"):
    font["post"].formatType = 3.0

opts = Options()
opts.flavor = "woff2"
opts.layout_features = ["kern"]
opts.hinting = False
opts.name_IDs = [1, 2, 4, 6]
opts.notdef_outline = True
sub = Subsetter(opts)
sub.populate(text=TEXT)
sub.subset(font)

for rec in font["name"].names:
    if rec.nameID in (1, 4):
        rec.string = "split mono" + ("" if rec.nameID == 1 else " " + font["name"].getDebugName(2))
    elif rec.nameID == 6:
        rec.string = "splitmono-" + font["name"].getDebugName(2).replace(" ", "")
font.flavor = "woff2"
font.save(out)
missing = [c for c in TEXT if ord(c) not in font.getBestCmap()]
print(out, "missing:", missing)
