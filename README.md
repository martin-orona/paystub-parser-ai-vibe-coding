## Debugger/runtime PDF loading fix

When running under tsx/VS Code debugging, `pdf-parse` may internally resolve a browser build of `pdfjs-dist`, which expects DOM APIs and can throw errors like:

- `DOMMatrix is not defined`
- `process.getBuiltinModule is not a function` (from ESM paths such as `pdfjs-dist/legacy/build/pdf.mjs`)

To make PDF text extraction stable in all environments without adding dependencies or changing the build, we apply two minimal safeguards in `src/parser.ts`:

1) Prefer the Node/CommonJS path for `pdf-parse` by using `require('pdf-parse')` instead of dynamic `import()`.
2) Provide a tiny no-op `DOMMatrix` stub only if it’s missing. This prevents crashes if a browser-oriented path is accidentally chosen at runtime in a debugger.

Excerpt (inside `loadPdfContent`):

```ts
// Provide a minimal DOMMatrix stub for debug environments that pull a browser path
if (typeof (globalThis as any).DOMMatrix === 'undefined') {
	(globalThis as any).DOMMatrix = class {
		constructor(..._args: any[]) {}
	};
}

// Load pdf-parse via CommonJS require to prefer its Node path
// eslint-disable-next-line @typescript-eslint/no-var-requires
const pdfCjs: any = require('pdf-parse');
const PDFParseCtor = pdfCjs.PDFParse || pdfCjs.default || pdfCjs;
const parser = new PDFParseCtor(new Uint8Array(dataBuffer));
```

Notes:
- You might see warnings like: `Warning: UnknownErrorException: Ensure that the standardFontDataUrl API parameter is provided.` These are emitted by `pdfjs-dist` and are benign for text extraction.
- Avoid requiring unexported subpaths like `pdf-parse/node/cjs`—they’re not part of the package exports and can trigger `ERR_PACKAGE_PATH_NOT_EXPORTED`.

This approach keeps changes minimal and contained to `src/parser.ts`, ensuring PDF text extraction works reliably during development and debugging.

## Text item delimiter

PDF text content is composed of many small text items that can be positioned close together. By default, extracting text can produce squashed output like "GrossPay1234.56" where separate items run together.

To make parsing and debugging easier, we configure pdf-parse to insert a visible delimiter between each text item:

```ts
const textResult = await parser.getText({
    itemJoiner: ' | ',
});
```

This produces output like: "GrossPay | 1234.56", making it clear where individual PDF text elements begin and end.

- The delimiter is currently hardcoded as `' | '` in `src/parser.ts`.
- This applies to all text extraction and helps identify field boundaries during parsing development.
- pdf-parse's `lineEnforce` (enabled by default) still inserts newlines when vertical spacing indicates a new line.

## Horizontal line detection

Many paystubs use horizontal rules (lines) to visually separate data tables and sections. To make these structural boundaries visible in extracted text, we detect horizontal lines from the PDF's drawing operations and insert markers in the output.

The extraction process:
1. For each page, retrieve both text content (with positions) and the operator list (drawing commands)
2. Scan operator arguments for patterns matching thin horizontal rectangles or horizontal line segments
3. Sort detected lines by Y position and merge lines within 2 pixels of each other
4. Insert `[═══ HORIZONTAL LINE ═══]` markers at the appropriate vertical positions in the text output

Example output:
```
 | Check Date |   | Voucher Number
[═══ HORIZONTAL LINE ═══]
 | July 3, 2025 |   | 88888
[═══ HORIZONTAL LINE ═══]
Direct Deposits |   | Type |   | Account |   | Amount
[═══ HORIZONTAL LINE ═══]
```

Detection criteria:
- Rectangles with `height < 5` and `width > 50` (thin horizontal bars)
- Line segments where Y positions match (within 1 pixel) and X span > 50

This makes table boundaries explicit in the text, simplifying regex or position-based parsing logic.

