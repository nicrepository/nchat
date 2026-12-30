# Synthetic attachment corpus

All files are synthetic and contain no customer/SAP documents or personal data.
Office/ODF packages contain a minimal cost document/table/slide, without macros,
external relationships, embedded objects or formulas, except where noted below. The RTF was written by
LibreOffice 26.8 from the same kind of document, with its author and dates
removed. PDF offsets are computed; images are uniform 16×16 pixels. Media files
contain generated silence/black video.
Every allowed catalog extension needs a file in this directory. The isolated
receipt integration uploads the same files and checks the downloaded originals.
The M4A is AAC and has an `M4A ` major brand. The OGA contains Vorbis and the OPUS
contains Opus. The ZIP contains baseline TXT and CSV entries, so it can be admitted
with the Archives profile alone.
The local-formula XLSX includes a cached sum and formatted text, a UTF-8 BOM and package-root relationships.
The formula-families XLSX covers local lookups, statistics, dates and formatting.
The LibreOffice XLSX is a round trip of that synthetic workbook through Calc 26.8.1.
`document-slides.pptx` was written by LibreOffice 26.8: four landscape slides, the
third one hidden, each with a speaker note that a reader must never be shown.
`workbook-tabs.xlsx` and `workbook-tabs.ods` are the same workbook, written by
LibreOffice 26.8: two visible tabs and a hidden one, with values in Brazilian
formats. The ODS also has a cell comment. A reader must never be shown the hidden
tab nor the comment.
`document-rendered.pdf` was generated with Ghostscript for issue #1244 to cover
legitimate document bytes that resemble PDF control markers.
The corpus is test input, not an interoperability certification for SAP or Office.
