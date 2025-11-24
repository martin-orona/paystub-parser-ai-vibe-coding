# Paystub Parser - Technical Specification

## Architecture

### Project Structure (current)
```
src/
├── index.ts           # CLI entry point and argument parsing (commander)
├── parser.ts          # PDF extraction, table discovery/formatting, metadata section
├── extractor.ts       # Regex-based field extraction using rules JSON
├── regex.rules.json   # Configurable regex rules for unformatted field extraction
└── output/
    ├── csv.ts         # CSV formatting utilities for pay data output
    ├── excel.ts       # Excel formatting utilities for pay data output
    └── field_mappings.json  # Human-readable column names for CSV/Excel headers
```

## Current Capabilities

- Table formatting from PDFs into stable, pipe-delimited text with headers, body, and summary separators.
- Optional metadata section rendering (company/employee/check info) above tables.
- Horizontal rule detection to isolate tables and avoid side-by-side bleed.
- PII-safe fixture generation: output structured `raw_pdf` JSON with `pagesDetailed`, optionally omitting binary.
- Regex-based, rules-driven field extraction from the formatted text into an unformatted JSON object.
- CSV output: Extracted pay data can be output in CSV format with human-readable column headers from configurable field mappings.
- Excel output: Extracted pay data can be output in Excel (.xlsx) format using the same field mappings as CSV.

Note: A fully structured typed Paystub object is not yet emitted by the CLI; `parsePaystub()` remains a placeholder.

## API Design

- Entry: `main(args?: string[]): Promise<void>` in `src/index.ts` invoked when run directly.
- PDF text extraction/formatting: `loadPdfContent()` and friends in `src/parser.ts`.
- Fixture processing: `processRawPdfPages()` in `src/parser.ts` accepts `pagesDetailed` from `raw_pdf`.
- Rules engine: `loadRules()` and `extractPayData()` in `src/extractor.ts`.

### CLI Interface

#### Parameters
```bash
--directory, -d <path>    Directory containing paystub PDF files [optional]
--file <files...>         Specific file(s) to parse (absolute, CWD-relative, or relative to --directory) [optional]
--file-pattern <regex>    Regex pattern to filter files [optional]
--file-pattern-flags <flags>  Regex flags (e.g., 'i', 'im') [optional]
```

#### Options
```bash
--format, -f <type>       Output format (json|csv) [default: json]
--output, -o <path>       Output file path [optional]
--verbose, -v             Verbose logging [optional]
--continue                Continue on errors during batch processing [optional]
--pay-data:regex-parsing-rules <path>  JSON file with regex rules [optional]
--pdf-content:include-horizontal-lines  Include horizontal lines in text output [optional]
--pdf-content:raw-text     Use pdf-parse default raw text (no grouping) [optional]
--output:raw_text         Write raw parsed PDF text to output file [optional]
--output:unprocessed_table_text Output parsed table text without regex extraction [optional]
--output:raw_pdf          Output full pdf-parse content object for test generation [optional]
--output:raw_pdf_omit_binary  Omit binaryBase64 from raw_pdf output [optional]
--output:unformatted      Output raw pay data object from regex extraction [optional]
--output:csv              Output extracted pay data in CSV format (default if no output mode specified) [optional]
--output:json             Output extracted pay data in JSON format [optional]
--output:excel            Output extracted pay data in Excel (.xlsx) format [optional]
--output:console          Output to console instead of/in addition to file [optional]
--input:raw_pdf <path>    Use previously extracted raw PDF JSON as input [optional]
--test:fixtures:generate  Generate complete test fixtures (JSON, table text, PII-scrubbed) [optional]
--test:fixtures:scrub_pii Scrub PII from test fixtures using Excel mapping [optional]
--test:fixtures:scrub_pii_source <path>   Excel file with PII scrubbing mappings [required with scrub_pii or generate]
--test:fixtures:scrub_pii_paystub <name>  Source paystub filename for PII mapping lookup [required with scrub_pii]
--test:fixtures:scrub_pii_target <paths...> Target files to scrub (JSON or TXT) [required with scrub_pii]
```

#### Usage Examples
```bash
# Parse all PDFs in a directory
paystub-parser --directory ./data/paystubs

# Parse a specific file (full or relative path); `--directory` optional
paystub-parser --file "./data/paystubs/statement.pdf"
paystub-parser --directory ./data/paystubs --file "statement.pdf"

# Parse multiple specific files
paystub-parser --file "file1.pdf" "file2.pdf" "file3.pdf"
paystub-parser --directory ./data/paystubs --file "statement1.pdf" "statement2.pdf"

# Parse with file pattern filter (exclude files with "summary" in name)
paystub-parser -d ./data/paystubs --file-pattern "^(?!.*summary).*\.pdf$" --file-pattern-flags im

# Extract pay data to CSV with custom parsing rules
paystub-parser -d ./data/paystubs --pay-data:regex-parsing-rules ./rules.json --output:csv --output:file results.csv

# Extract pay data to CSV (default output mode)
paystub-parser --file ./data/paystubs/statement.pdf --output:csv --output:console

# Extract pay data to JSON
paystub-parser --file ./data/paystubs/statement.pdf --output:json --output:console

# Extract pay data to Excel
paystub-parser --file ./data/paystubs/statement.pdf --output:excel --output:file results.xlsx

# Verbose mode
paystub-parser -d ./data/paystubs --verbose

# Generate PII-safe test fixture (without PDF binary)
paystub-parser -d ./data/paystubs --file "statement.pdf" --output:raw_pdf --output:raw_pdf_omit_binary --output:file fixture.json

# Process test fixture through table extraction
paystub-parser --input:raw_pdf fixture.json --output:unprocessed_table_text --output:console

# Extract unformatted pay data using rules (from a fixture)
paystub-parser --input:raw_pdf fixture.json --output:unformatted --output:console

# Generate complete test fixtures with PII scrubbing (all-in-one)
paystub-parser --file "data/paystubs/statement.pdf" \
  --test:fixtures:generate \
  --test:fixtures:scrub_pii_source "data/pii-mapping.xlsx"

# Generate test fixtures step-by-step (equivalent to above)
paystub-parser --file "data/paystubs/statement.pdf" --output:raw_pdf --output:file "fixtures/paystub_20250815.json"
paystub-parser --input:raw_pdf "fixtures/paystub_20250815.json" --output:unprocessed_table_text --output:file "fixtures/paystub_20250815_tables.txt"
paystub-parser --test:fixtures:scrub_pii --test:fixtures:scrub_pii_source "data/pii-mapping.xlsx" --test:fixtures:scrub_pii_paystub "statement.pdf" --test:fixtures:scrub_pii_target "fixtures/paystub_20250815.json"
paystub-parser --test:fixtures:scrub_pii --test:fixtures:scrub_pii_source "data/pii-mapping.xlsx" --test:fixtures:scrub_pii_paystub "statement.pdf" --test:fixtures:scrub_pii_target "fixtures/paystub_20250815_tables.txt"
```

#### Parameter Details

**`--directory` (optional)**
- When provided, enables batch processing (directory scan)
- Must be a valid directory path (relative or absolute)
- All PDF files in directory will be processed unless filtered

**`--file` (optional)**
- Path to a single PDF. Can be:
  - Absolute path
  - Relative to current working directory
  - Relative to `--directory` if provided
- Only this specific file will be parsed
- Mutually exclusive with `--file-pattern` (if both are present, `--file` takes precedence)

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

**`--output:unprocessed_table_text` (optional)**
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
- Does not require `--directory`

**`--test:fixtures:generate` (optional)**
- All-in-one command to generate complete test fixtures with PII scrubbing
- Requires `--file` to specify the source paystub PDF
- Requires `--test:fixtures:scrub_pii_source` for PII mapping Excel file
- Automatically performs three steps:
  1. Extracts raw PDF JSON to `fixtures/paystub_YYYYMMDD.json` (check date from PDF)
  2. Generates table text to `fixtures/paystub_YYYYMMDD_tables.txt`
  3. Scrubs PII from both files using the Excel mapping
- Auto-generates simplified JSON variant: `fixtures/paystub_YYYYMMDD.simplified.json`
- Uses the same `processRawPdfPages()` function as `--input:raw_pdf` for consistent output
- Example: `--test:fixtures:generate --file "statement.pdf" --test:fixtures:scrub_pii_source "pii-map.xlsx"`

**`--test:fixtures:scrub_pii` (optional)**
- Scrubs PII (Personally Identifiable Information) from test fixture files
- Requires three parameters:
  - `--test:fixtures:scrub_pii_source`: Excel file with PII mappings
  - `--test:fixtures:scrub_pii_paystub`: Source paystub filename for lookup in Excel
  - `--test:fixtures:scrub_pii_target`: One or more files to scrub (JSON or TXT)
- Supports field-label-aware replacement (e.g., different values for "Employee ID" vs "Check Number")
- Works with both raw PDF JSON files and table text files
- Example: `--test:fixtures:scrub_pii --test:fixtures:scrub_pii_source "map.xlsx" --test:fixtures:scrub_pii_paystub "statement.pdf" --test:fixtures:scrub_pii_target "fixture.json" "fixture.txt"`

**`--test:fixtures:scrub_pii_source <path>` (required with scrub_pii or generate)**
- Path to Excel (.xlsx) file containing PII scrubbing mappings
- Excel format: columns for paystub filename, field label, old value, new value
- Used for field-label-aware replacement to avoid replacing the same number in different contexts
- Example: Employee ID "2606316" → "500", but separately Check Number "91786" → "123"

**`--test:fixtures:scrub_pii_paystub <name>` (required with scrub_pii)**
- Source paystub filename to look up in the PII mapping Excel file
- Should match the filename column in the Excel mapping
- Used to find the correct set of replacements for this specific paystub
- Example: `"20250815 - Classy - Pay Statement - 20250727 - 20250809.PDF"`

**`--test:fixtures:scrub_pii_target <paths...>` (required with scrub_pii)**
- One or more target files to scrub (JSON or TXT format)
- Can be relative or absolute paths
- For JSON files: scrubs text within `pagesDetailed[].textItems[].str` fields
- For TXT files: scrubs text content directly
- Example: `"fixtures/paystub_20250815.json" "fixtures/paystub_20250815_tables.txt"`

**`--output:csv` (optional)**
- Outputs extracted pay data in CSV format with human-readable column headers
- Default output mode when no other output mode is specified
- Uses field mappings from `src/output/field_mappings.json` for column headers
- Can be combined with `--output:console` or `--output:file`
- Output includes flattened pay data: check info, earnings, taxes, deductions, and deposits

**`--output:json` (optional)**
- Outputs extracted pay data in JSON format
- Preserves nested structure of pay data (check, gross_earnings, taxes, deductions, deposits)
- Can be combined with `--output:console` or `--output:file`
- For single files, outputs the data object directly; for multiple files, outputs an array

**`--output:excel` (optional)**
- Outputs extracted pay data in Excel (.xlsx) format
- Uses field mappings from `src/output/field_mappings.json` for column headers (same as CSV)
- Must be combined with `--output:file` (Excel files cannot be output to console)
- Default output file: `output.xlsx`
- Includes all flattened pay data fields with automatic column width sizing
```

## CSV Output Format

When using `--output:csv`, extracted pay data is formatted as CSV with the following columns:

**Column Headers** (from `src/output/field_mappings.json`):
- File
- Check Number
- Check Date
- Pay Period Start
- Pay Period End
- Salary
- Net Pay
- Federal Taxable Income
- Hours Worked
- Gross Earnings Hours
- Gross Earnings Period
- Gross Earnings Year to Date
- Gross Earnings Regular Hourly Rate
- Taxes Period
- Taxes Year to Date
- Deductions Period
- Deductions Year to Date
- Total Direct Deposits

**Field Mappings**: The CSV formatter loads human-readable column names from `src/output/field_mappings.json`. This file maps internal field keys (e.g., `check_number`, `gross_earnings_ytd`) to display names (e.g., "Check Number", "Gross Earnings Year to Date").

**Example Output**:
```csv
File,Check Number,Check Date,Pay Period Start,Pay Period End,Salary,Net Pay,Federal Taxable Income,Hours Worked,Gross Earnings Hours,Gross Earnings Period,Gross Earnings Year to Date,Gross Earnings Regular Hourly Rate,Taxes Period,Taxes Year to Date,Deductions Period,Deductions Year to Date,Total Direct Deposits
statement.pdf,91786,"August 15, 2025","July 27, 2025","August 9, 2025","8,081.54","4,980.96","8,041.64",80.00,80.00,"8,120.84","28,402.92",101.0192,"2,988.75","10,255.42",151.13,453.39,"4,980.96"
```

**Customizing Column Headers**: Edit `src/output/field_mappings.json` to change column names without modifying code. The formatter includes fallback mappings if the file is missing.

## Dependencies

### Core
- `pdf-parse` - PDF text extraction
- `commander` - CLI argument parsing
- `xlsx` (SheetJS) - Excel file generation
- `zod` - Runtime type validation

### Development
- `typescript` - Type checking
- `tsx` - TypeScript execution
- `@types/node` - Node.js type definitions
- `vitest` - Testing framework

## Implementation Status

- CLI: Implemented (commander), including colon-scoped flags and intelligent file resolution.
- PDF extraction: Implemented with table discovery/formatting and metadata section.
- Fixtures: Implemented `--output:raw_pdf` and `--output:raw_pdf_omit_binary` for PII-safe JSON.
- Rules-based extraction: Implemented `extractPayData()` driving `--output:unformatted` from `regex.rules.json`.
- CSV output: Implemented with configurable field mappings for human-readable column headers.
- Excel output: Implemented using SheetJS with same field mappings as CSV.
- Structured typed output: Pending; `parsePaystub()` is a placeholder and not wired to CLI output yet.

## Example Usage

```bash
# Extract pay data to CSV (default output mode)
npm run dev -- --file "data/paystubs/statement.pdf" --output:csv --output:console

# Extract pay data to CSV file
npm run dev -- --file "data/paystubs/statement.pdf" --output:csv --output:file results.csv

# Extract pay data to JSON
npm run dev -- --file "data/paystubs/statement.pdf" --output:json --output:console

# Extract pay data to Excel
npm run dev -- --file "data/paystubs/statement.pdf" --output:excel --output:file results.xlsx

# Dev runner, single file relative to directory with formatted tables
npm run dev -- --directory data/paystubs --file "20250703 - Pay Statement - 20250623 - 20250628.PDF" --output:unprocessed_table_text --output:console

# From a pre-scrubbed fixture, print unformatted fields derived by regex rules
npm run dev -- --input:raw_pdf fixtures/paystub_20250815.json --output:unformatted --output:console

# Dump raw pdf-parse object (omit binary) to a file in the directory
npm run dev -- -d data/paystubs --file "statement.pdf" --output:raw_pdf --output:raw_pdf_omit_binary --output:file fixtures/statement_no_binary.json
```

## Test Fixture Generation

### Overview
The test fixture generation system provides a complete workflow for creating PII-safe test fixtures from source paystub PDFs. It ensures that both the JSON data and table text outputs are consistent and reproducible.

### Implementation Architecture

**Shared PDF Extraction Function:**
```typescript
extractRawPdfData(buffer: Buffer, includeBinary: boolean): Promise<RawPdfData>
```
- Used by both `--output:raw_pdf` and `--test:fixtures:generate` paths
- Ensures consistent font dictionary indices (e.g., `g_d0_f1` vs `g_d1_f1`)
- Avoids pdf.js double-initialization issues
- Includes horizontal line detection logic

**Shared Table Processing Function:**
```typescript
processRawPdfPages(pagesDetailed, verbose, tolerance, padColumns): string
```
- Used by both fixture generation and `--input:raw_pdf` processing
- Filters items above "Non Negotiable" marker
- Generates consistent pipe-delimited table text output
- Same parameters ensure identical output from identical input data

### Consistency Guarantee

The fixture generation workflow ensures that:
1. **`--test:fixtures:generate`** → produces `paystub_YYYYMMDD.json` and `paystub_YYYYMMDD_tables.txt`
2. **`--input:raw_pdf paystub_YYYYMMDD.json --output:unprocessed_table_text`** → produces identical table text

This is achieved by:
- Both paths use the same `extractRawPdfData()` function for PDF extraction
- Both paths use the same `processRawPdfPages()` function for table text generation
- Same function parameters (verbose=false, tolerance, padColumns=false)
- No intermediate processing or data transformation between steps

**Verification:**
```bash
# Generate fixtures
npm run dev -- --file "source.pdf" --test:fixtures:generate --test:fixtures:scrub_pii_source "map.xlsx"

# Regenerate table text from JSON
npm run dev -- --input:raw_pdf "fixtures/paystub_20250815.json" \
  --output:unprocessed_table_text --output:file "fixtures/verify.txt"

# Verify identical output
diff fixtures/paystub_20250815_tables.txt fixtures/verify.txt
# No output = identical files
```

### PII Scrubbing

**Field-Label-Aware Replacement:**
- Maps (paystub_file, field_label, old_value) → new_value
- Enables different replacement values for the same number in different contexts
- Example: Employee ID "2606316" → "500", but Check Number "91786" → "123"
- Avoids incorrect replacements where the same number appears in multiple fields

**Excel File Structure:**

The PII scrubbing Excel file contains structured data for multiple paystubs with this layout:

```
Row N:   | Paystub File |
Row N+1: | [Filename: "20250815 - Classy - Pay Statement - 20250727 - 20250809.PDF"] |
Row N+2: | (metadata) |
Row N+3: | Original Paystub Info |
...      | (more metadata) |
Row M:   | Source Data | [13 columns A-M] | PII Scrubbed Data | [13 columns N-Z] |
Row M+1: | [Source values] ... | [Scrubbed values] ... |
```

**Column Organization:**
- **Columns A-M** (13 columns): Source data (original/real values from PDF)
- **Columns N-Z** (13 columns): Scrubbed data (sanitized replacement values)
- The scrubbed data mirrors the exact layout of source data, offset by 13 columns

**Mapping Generation:**
- System compares each source cell (cols A-M) with corresponding scrubbed cell (cols N-Z)
- Creates mapping only when values differ
- Detects field labels by looking 1-3 columns left for text values
- Supports multiple mappings for same value with different field labels (context-aware)
- Uses Excel formatted values (cell.w) to match PDF display format (e.g., "9,560.00" not "9560")

**Table Types in Excel:**
1. **Earnings Statement**: Label-value pairs (label immediately left of value)
   - Example: Column J="Net Pay", Column K="4,980.96"
2. **Other Tables** (Direct Deposits, Earnings, Taxes, Deductions, Time Off): 
   - Label in first column, values in subsequent columns
   - Example: Column G="BANK OF AMERICA, N.A.", Column K="4,980.96"

**Supported File Types:**
- JSON: Scrubs `pagesDetailed[].textItems[].str` fields
- TXT: Scrubs text content directly

**Detailed Documentation:**
See `PII_SCRUBBING_GUIDE.md` for complete Excel format specification, examples, and troubleshooting guidance.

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
     --output:unprocessed_table_text --output:file expected_output.txt \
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

### PDF.js Legacy Build and Font Data Configuration (2025-11)

#### Node.js Compatibility and Warning Elimination
- The parser now **only requires and configures the legacy pdfjs-dist build** (`pdfjs-dist/legacy/build/pdf.js`) for all PDF parsing operations. This eliminates the warning:
  > Please use the `legacy` build in Node.js environments.
- The `standardFontDataUrl` is set **only** on the legacy build's `GlobalWorkerOptions`.
- The default (non-legacy) pdfjs-dist entry is never required, so no legacy warning is triggered.
- A suppression wrapper is in place to filter out any remaining `standardFontDataUrl` or legacy build warnings from pdf.js, ensuring a clean console for users.
- These changes are implemented in both `src/parser.ts` and the CLI's raw PDF path in `src/index.ts`.

#### User Impact
- Users will no longer see font or legacy build warnings when running the CLI, regardless of environment (Node, tsx, VS Code debug, etc).
- No CLI flags are needed for this behavior; it is always on.
- All PDF parsing and extraction features remain unchanged and stable.

#### Implementation Summary
- See `src/parser.ts` for:
  - Only requiring `pdfjs-dist/legacy/build/pdf.js` for font config
  - Setting `GlobalWorkerOptions.standardFontDataUrl` on the legacy build
  - Suppression of known noisy pdf.js warnings
- See `src/index.ts` for:
  - Raw PDF path also configures only the legacy build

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
