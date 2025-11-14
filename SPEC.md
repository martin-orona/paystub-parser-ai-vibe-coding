# Paystub Parser - Technical Specification

## Architecture

### Project Structure
```
src/
├── index.ts           # CLI entry point
├── parser/
│   ├── pdfParser.ts   # PDF text extraction
│   ├── dataExtractor.ts # Parse text into structured data
│   └── validator.ts   # Validate extracted data
├── types/
│   └── paystub.ts     # TypeScript type definitions
├── output/
│   ├── jsonWriter.ts  # JSON output formatter
│   └── csvWriter.ts   # CSV output formatter
└── utils/
    ├── fileUtils.ts   # File operations
    └── logger.ts      # Logging utilities
```

## Type Definitions

```typescript

interface Metadata {
  fileName: string;
  parsedAt: Date;
  parserVersion: string;
  warnings: string[];
}

```

## API Design

### Main Function
```typescript
async function run(args: any): Promise<void>
```

### Batch Processing
```typescript
```

### CLI Interface

#### Parameters
```bash
--directory, -d <path>    Directory containing paystub PDF files [required]
--file <filename>         Specific file to parse (relative to directory) [optional]
--file-pattern <regex>    Regex pattern to filter files [optional]
--file-pattern-flags <flags>  Regex flags (e.g., 'i', 'im') [optional]
```

#### Options
```bash
--format, -f <type>       Output format (json|csv) [default: json]
--output, -o <path>       Output file path [optional]
--verbose, -v             Verbose logging [optional]
--continue                Continue on errors during batch processing [optional]
--pay-data-regex-parsing-rules <path>  JSON file with regex rules [optional]
--output:raw_text         Write raw parsed PDF text to output file [optional]
--output:unprocessed_text Output parsed table text without regex extraction [optional]
--output:raw_pdf          Output full pdf-parse content object for test generation [optional]
--output:raw_pdf_omit_binary  Omit binaryBase64 from raw_pdf output [optional]
--output:console          Output to console instead of/in addition to file [optional]
--input:raw_pdf <path>    Use previously extracted raw PDF JSON as input [optional]
```

#### Usage Examples
```bash
# Parse all PDFs in a directory
paystub-parser --directory ./data/paystubs

# Parse a specific file in the directory
paystub-parser --directory ./data/paystubs --file "statement.pdf"

# Parse with file pattern filter (exclude files with "summary" in name)
paystub-parser -d ./data/paystubs --file-pattern "^(?!.*summary).*\.pdf$" --file-pattern-flags im

# With custom parsing rules and CSV output
paystub-parser -d ./data/paystubs --pay-data-regex-parsing-rules ./rules.json --format csv --output results.csv

# Verbose mode
paystub-parser -d ./data/paystubs --verbose

# Generate PII-safe test fixture (without PDF binary)
paystub-parser -d ./data/paystubs --file "statement.pdf" --output:raw_pdf --output:raw_pdf_omit_binary --output:file fixture.json

# Process test fixture through table extraction
paystub-parser --input:raw_pdf fixture.json --output:unprocessed_text --output:console -d ./data/paystubs
```

#### Parameter Details

**`--directory` (required)**
- Must be a valid directory path
- Can be relative or absolute
- All PDF files in directory will be processed unless filtered

**`--file` (optional)**
- Filename relative to the directory specified in `--directory`
- Only this specific file will be parsed
- Mutually exclusive with `--file-pattern`
- If both `--file` and --file-pattern` are precent, `--file` takes precedence

**`--file-pattern` (optional)**
- Regular expression to filter the files, by name, in the `--directory` directory
- Applied to filenames only (not full paths)
- Use with `--file-pattern-flags` for case-insensitive matching
- Example: `^(?!.*summary).*\.pdf$` excludes files containing "summary"

**`--file-pattern-flags` (optional)**
- Regex flags: `i` (case-insensitive), `m` (multiline), `g` (global)
- Combine flags: `im` for case-insensitive multiline
- Only used when `--file-pattern` is specified

**`--output:raw_text` (optional)**
- Outputs the raw text extracted from the PDF without any processing
- Useful for debugging PDF text extraction issues
- Text includes the item delimiter (" | ") between PDF text elements

**`--output:unprocessed_text` (optional)**
- Outputs formatted tables and metadata without regex-based field extraction
- Shows the structured table layout with headers, separators, and data rows
- Useful for validating table extraction before regex parsing

**`--output:raw_pdf` (optional)**
- Outputs the complete pdf-parse data structure as JSON
- Includes: page count, metadata, full text, and detailed page structure
- By default includes `binaryBase64` field with entire PDF encoded as base64
- Useful for generating test fixtures

**`--output:raw_pdf_omit_binary` (optional)**
- When used with `--output:raw_pdf`, omits the `binaryBase64` field
- Reduces fixture file size by ~98%
- Enables PII-safe test fixtures (binary contains entire original PDF)
- Output includes only structured data: text items with positions, horizontal rules, font info
- **Note:** Flag uses underscore (`_omit_binary`), not colon (`:omit-binary`)

**`--output:console` (optional)**
- Outputs results to console (stdout) instead of or in addition to a file
- Can be combined with `--output:file` to write to both console and file

**`--input:raw_pdf` (optional)**
- Uses a previously extracted raw PDF JSON file as input instead of reading a PDF
- Processes the structured data through the same table extraction logic as live PDFs
- Enables testing with PII-scrubbed fixtures
- Must specify `-d` (directory) even though no PDF files are read (required by CLI parser)
```

## Dependencies

### Core
- `pdf-parse` - PDF text extraction
- `commander` - CLI argument parsing
- `zod` - Runtime type validation

### Development
- `typescript` - Type checking
- `tsx` - TypeScript execution
- `@types/node` - Node.js type definitions
- `vitest` - Testing framework

## Implementation Plan

### Phase 1: CLI
1. Implement command-line interface
2. Add file path resolution
3. Create output formatters (JSON/CSV)

### Phase 2: Core Parser
1. Set up TypeScript types
2. Implement PDF text extraction
3. Create basic text parsing logic
4. Validate extracted data

### Phase 3: Error Handling
1. Add validation and error messages
2. Implement partial data extraction
3. Create warning system

### Phase 4: Testing & Documentation
1. Write unit tests
2. Create integration tests
3. Add usage examples
4. Write README

## Example Usage

```bash
# CLI usage
npm run dev -- --directory "data/paystubs" --file "20250703 - Classy - Pay Statement - 20250623 - 20250628.PDF"
# --file-pattern ^(?!.*summary).*\.pdf$ --file-pattern-flags im --pay-data-regex-parsing-rules src/regex.rules.json --verbose


# Expected output:
{
  "employee": {
    "name": "John Doe",
    "employeeId": "12345"
  },
  "payPeriod": {
    "startDate": "2024-01-01",
    "endDate": "2024-01-15",
    "payDate": "2024-01-20"
  },
  "earnings": {
    "regularPay": 4000,
    "overtime": 500,
    "grossPay": 4500
  },
  "deductions": [
    { "type": "federal_tax", "description": "Federal Income Tax", "amount": 900 },
    { "type": "401k", "description": "401(k) Contribution", "amount": 450 }
  ],
  "netPay": 3150
}
```

## Error Handling

### Error Types
```typescript
class PaystubParseError extends Error {
  code: 'INVALID_PDF' | 'MISSING_FIELDS' | 'PARSE_ERROR';
  filePath: string;
}
```

### Validation Rules
- Employee name is required
- At least one pay period date must be present
- Gross pay must be a positive number
- Net pay cannot exceed gross pay
- All monetary values must be valid numbers

## Testing Strategy

### Unit Tests
- Test each parser function independently
- Mock PDF text extraction
- Validate type conversions

### Integration Tests
- Parse sample paystubs from different formats
- Test batch processing
- Verify error handling

### PII-Safe Test Fixtures
To enable testing without exposing sensitive personal information:

1. **Generate fixture**: Extract structured PDF data without the binary
   ```bash
   npm run dev -- -d data/paystubs --file "statement.pdf" \
     --output:raw_pdf --output:raw_pdf_omit_binary \
     --output:file fixtures/test_paystub.json
   ```

2. **Scrub PII**: Edit the JSON file to replace sensitive values in `pagesDetailed[].textItems[].str`:
   - Employee names → Generic names ("Jane Doe")
   - Employee IDs → Generic IDs ("1234567")
   - Account numbers → Masked values ("***1234")
   - Addresses → Generic addresses

3. **Test processing**: Verify the scrubbed fixture produces expected output
   ```bash
   npm run dev -- --input:raw_pdf fixtures/test_paystub.json \
     --output:unprocessed_text --output:file expected_output.txt \
     -d data/paystubs
   ```

4. **Commit safely**: The fixture contains no PDF binary or PII, safe for version control

Benefits:
- ~98% smaller file size (no base64-encoded PDF binary)
- No PII exposure in version control
- Identical processing to live PDFs (uses same `formatPagesWithTables()` function)
- Enables regression testing without real paystub data

### Test Coverage Goal
- Minimum 80% code coverage
- 100% coverage for critical parsing logic

## PDF Text Extraction Implementation Details

### Runtime Environment Compatibility

When running under tsx/VS Code debugging, `pdf-parse` may internally resolve a browser build of `pdfjs-dist`, which expects DOM APIs and can cause runtime errors. To ensure stable PDF text extraction across all environments:

1. **Use CommonJS require**: Load `pdf-parse` via `require('pdf-parse')` instead of dynamic `import()` to prefer the Node/CommonJS path
2. **DOMMatrix stub**: Provide a minimal no-op `DOMMatrix` class when undefined to prevent crashes if a browser-oriented path is accidentally chosen

Implementation in `src/parser.ts`:
```typescript
// Provide a minimal DOMMatrix stub for debug environments that pull a browser path
if (typeof (globalThis as any).DOMMatrix === 'undefined') {
    (globalThis as any).DOMMatrix = class {
        constructor(..._args: any[]) {}
    };
}

// Load pdf-parse via CommonJS require to prefer its Node path
const pdfCjs: any = require('pdf-parse');
const PDFParseCtor = pdfCjs.PDFParse || pdfCjs.default || pdfCjs;
const parser = new PDFParseCtor(new Uint8Array(dataBuffer));
```

**Note**: Warnings like `UnknownErrorException: Ensure that the standardFontDataUrl API parameter is provided` are emitted by `pdfjs-dist` and are benign for text extraction purposes.

### Text Item Delimiting

PDF text content consists of many small text items positioned close together. Without delimiters, extraction produces squashed output like "GrossPay1234.56". 

**Solution**: Configure pdf-parse's `itemJoiner` parameter to insert a visible delimiter between each text item:

```typescript
const textResult = await parser.getText({
    itemJoiner: ' | ',
});
```

This produces: "GrossPay | 1234.56", making individual PDF text elements clearly distinguishable for parsing logic.

- Delimiter: `' | '` (hardcoded in `src/parser.ts`)
- pdf-parse's `lineEnforce` (enabled by default) still inserts newlines based on vertical spacing

### Horizontal Line Detection

Many paystubs use horizontal rules to visually separate data tables and sections. To make these structural boundaries explicit in extracted text, we detect horizontal lines from PDF drawing operations and insert markers.

**Algorithm**:
1. For each page, retrieve text content (with positions) and operator list (drawing commands)
2. Scan operator arguments for patterns matching horizontal line geometry:
   - 4-argument operations (rectangles) where `height < 5` and `width > 50`
   - 2-argument operations (line segments) where Y positions match (within 1 pixel) and X span > 50
3. Sort detected lines by Y position and merge lines within 2 pixels of each other
4. Insert `[═══ HORIZONTAL LINE ═══]` markers at appropriate vertical positions in text output

**Example output**:
```
 | Check Date |   | Voucher Number
[═══ HORIZONTAL LINE ═══]
 | July 3, 2025 |   | 88888
[═══ HORIZONTAL LINE ═══]
Direct Deposits |   | Type |   | Account |   | Amount
[═══ HORIZONTAL LINE ═══]
```

This approach:
- Avoids hardcoded operator codes (which vary across pdfjs versions)
- Looks for argument patterns instead, making it more robust
- Makes table boundaries explicit for regex or position-based parsing logic

**Implementation**: See `extractTextWithHorizontalLineMarkers()`, `detectHorizontalLines()`, and `buildTextWithLineMarkers()` in `src/parser.ts`.

### Extraction Modes and Default Semantics

We support three extraction modes to balance fidelity and simplicity:

1) Raw mode (CLI: `--pdf-content:raw-text`)
  - Uses `parser.getText()` without a custom joiner.
  - No delimiter, no grouping, no rule detection.

2) Default mode (no special flag)
  - Uses per-page `getTextContent()` to avoid artifacts seen with `getText()`.
  - Joins visible items with `" | "` as a delimiter.
  - Applies boundary cleanup per line (strip leading/trailing delimiters only) and drops whitespace-only runs.
  - Prevents side-by-side table intermingling via rule-based grouping:
    - Detects horizontal rules and records their x-ranges; assigns items on a line to the nearest rule above whose x-range contains the item (small x-margin, limited vertical distance).
    - Items outside any rule range are placed into coarse x-clusters to avoid merging unrelated content.
    - Emits groups left-to-right; fields within a group are joined with `" | "` and groups are separated by a tab ("\t").

3) Enhanced mode (CLI: `--pdf-content:include-horizontal-lines`)
  - Retrieves text content and operator lists.
  - Detects horizontal lines and inserts `[═══ HORIZONTAL LINE ═══]` markers in the output.
  - Uses column grouping to keep parallel columns/tables distinct.

Rule-based grouping thresholds (subject to tuning):
- Vertical association window: 60 units below the rule.
- X-range margin: 4 units.
- Free-content x-cluster width: 80 units.

Key implementation points:
- `extractTextWithoutHorizontalLines()` performs default-mode extraction and grouping.
- `detectHorizontalRulesWithRanges()` infers table widths from rectangles and horizontal line segments.
