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

### Test Coverage Goal
- Minimum 80% code coverage
- 100% coverage for critical parsing logic
