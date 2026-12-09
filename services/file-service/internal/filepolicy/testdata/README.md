# Synthetic attachment corpus

All files are synthetic and contain no customer/SAP documents or personal data.
Office/ODF packages contain a minimal cost document/table/slide, without macros,
external relationships, embedded objects or formulas. PDF offsets are computed;
images are uniform 16×16 pixels. Media files contain generated silence/black video.
The local-formula XLSX includes a cached sum and formatted text, a UTF-8 BOM and package-root relationships.
The formula-families XLSX covers local lookups, statistics, dates and formatting.
The LibreOffice XLSX is a round trip of that synthetic workbook through Calc 26.8.1.
`document-rendered.pdf` was generated with Ghostscript for issue #1244 to cover
legitimate document bytes that resemble PDF control markers.
The corpus is test input, not an interoperability certification for SAP or Office.
