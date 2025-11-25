# Paystub Parser - AI Coding Agent Instructions

## Non‑negotiable guardrails

* Scope discipline:
  * Do only what the user explicitly asks. Do not add features, files, dependencies, or docs beyond the request.
  * If you think more work is needed or helpful, ask first; don’t proceed without confirmation.
* Minimal diffs:
  * Change as few files/lines as necessary; avoid refactors unless requested.
  * Don’t reformat or reorganize unrelated code.
* No side quests:
  * Don’t create new modules, sample data, or scaffolding unless the user asked for them.
* Clarify before you code when:
  * Requirements are ambiguous, or multiple valid approaches exist.
  * The task would expand scope (new files/deps/config).
* Progress etiquette:
  * After completing the requested change, stop. Don’t implement adjacent improvements.
  * If you hit blockers, summarize options and wait for direction.

Decision checklist (run before any change)
- [ ] My change is strictly limited to the user’s request.
- [ ] No new files/dependencies/config created without explicit approval.
- [ ] Only the minimal necessary lines are edited.
- [ ] No unrelated refactors, formatting, or docs changes.
- [ ] Ambiguities were clarified, or I left a concise question instead of assuming.

## Project Overview
A TypeScript CLI tool for parsing PDF paystubs from a specific employer and extracting structured financial data. The project is in early development stage with specifications defined but core implementation pending.

## Architecture & Structure

### Current State
- **`src/index.ts`**: Main CLI entry point with commander setup, PII scrubbing, and output handling
- **`src/parser.ts`**: PDF extraction and text parsing logic using `pdf-parse`
- **`src/extractor.ts`**: Regex-based data extraction using rules from `regex.rules.json`
- **`src/excelTableDetection.ts`**: Reusable Excel table detection utilities for PII scrubbing
- **`src/regex.rules.json`**: Field extraction patterns and rules
- **`src/output/`**: Output formatters (CSV, Excel)

### Data Flow
1. CLI accepts directory + optional file/pattern filters
2. PDF text extraction → structured text (`parser.ts`)
3. Regex-based parsing → typed data structures (`extractor.ts`)
4. Validation of extracted fields
5. Output as JSON, CSV, or Excel

## Key Domain Knowledge

### Real-World Data Characteristics
- 140+ historical paystubs from 2020-2025 available for testing
- Multiple file types: regular statements, bonuses, adjustments, summaries
- One JPG file exists alongside PDFs (test edge case handling)

## CLI Interface (from SPEC.md)

### Required vs Optional Parameters
```bash
--directory, -d <path>              # REQUIRED: Directory with PDFs
--file <filename>                   # Optional: Single file (overrides --file-pattern)
--file-pattern <regex>              # Optional: Filter by filename regex
--file-pattern-flags <flags>        # Optional: Regex flags (i, m, g)
--pay-data-regex-parsing-rules <path>  # Optional: Custom parsing rules JSON
--format, -f <type>                 # Optional: json|csv (default: json)
--output, -o <path>                 # Optional: Output file path
--verbose, -v                       # Optional: Verbose logging
--continue                          # Optional: Continue on errors
```

### Example Invocations (from SPEC.md)
```bash
# Process all PDFs in directory
npm run dev -- --directory data/paystubs

# Single file
npm run dev -- --directory data/paystubs --file "20250703 - Pay Statement - 20250623 - 20250628.PDF"

# Exclude summaries (critical pattern)
npm run dev -- -d data/paystubs --file-pattern "^(?!.*summary).*\.pdf$" --file-pattern-flags im
```

## Development Workflow

### Running the Project
- **Development**: `npm run dev` (uses `tsx` for direct TypeScript execution)
- **Build**: `npm run build` (TypeScript compilation to `dist/`)
- **Production**: `npm start` (runs compiled JavaScript)

### Debugging
- VS Code launch config exists: "Process Paystubs" configuration
- Pre-configured with test file: `20250703 - Pay Statement - 20250623 - 20250628.PDF`
- References non-existent `src/regex.rules.json` file (to be created)

### TypeScript Configuration
- Target: ES2022, CommonJS modules
- Strict mode enabled
- Output: `dist/` directory
- Source: `src/` directory

## Implementation Priorities (from SPEC.md)

### Phase 1: CLI Foundation
- Implement `commander` for argument parsing
- File path resolution and glob pattern support
- Validate directory/file existence
- Output formatters (JSON/CSV writers)

### Phase 2: Core Parser
- Choose PDF library: `pdf-parse` (specified in SPEC.md)
- Extract text from PDFs
- Implement parsing strategy (regex-based or position-index)
- Define TypeScript types in `types/paystub.ts`

### Phase 3: Data Extraction Requirements
Extract these fields (from `REQUIREMENTS.md`):
- Employee: name, ID, department
- Pay period: start/end dates, pay date
- Earnings: regular pay, overtime, bonuses, gross pay
- Deductions: federal tax, state tax, 401k, insurance (with type + description)
- Net pay
- Year-to-date totals

### Phase 4: Error Handling
- Validation rules: employee name required, positive gross pay, net pay ≤ gross pay
- Partial data extraction with warnings
- Continue-on-error mode for batch processing

## Project Conventions

### File Organization
- **`src/index.ts`**: CLI entry point, orchestration, PII scrubbing logic
- **`src/parser.ts`**: PDF parsing and table extraction
- **`src/extractor.ts`**: Regex-based field extraction
- **`src/excelTableDetection.ts`**: Excel table/column detection for PII scrubbing
- **`src/output/`**: Output formatters (csv.ts, excel.ts, field_mappings.json)
- **`fixtures/`**: Test fixture JSON/TXT files (PII-scrubbed)

### Error Handling Pattern (from SPEC.md)
```typescript
class PaystubParseError extends Error {
  code: 'INVALID_PDF' | 'MISSING_FIELDS' | 'PARSE_ERROR';
  filePath: string;
}
```
### Validation
- Use `zod` for runtime type validation (planned dependency)
- Define schemas for paystub data structures
- Validate incoming data against schemas
- Handle validation errors gracefully
- Log validation errors for debugging
- Extract validation logic into a separate function/module in order to make code logic easier to maintain

### Testing Strategy
- Unit tests for parser functions (mock PDF extraction)
- Test type conversions and validations
- Integration tests with real paystub samples

## Dependencies

### Production (Planned)
- `pdf-parse`: PDF text extraction
- `commander`: CLI argument parsing
- `zod`: Runtime type validation

### Development (Installed)
- `typescript`: Type checking
- `tsx`: TypeScript execution
- `@types/node`: Node.js types
- `vitest`: Testing framework (planned)

## Critical Context for AI Agents

1. **Core implementation exists**: `src/index.ts`, `src/parser.ts`, `src/extractor.ts` contain working code. Review actual implementation, not just specs.

2. **Real data exists**: Use `data/paystubs/` for testing. Always test with actual files, especially edge cases (BONUS, summary, adjustment files).

3. **Regex-based parsing**: The `--pay-data-regex-parsing-rules` option loads rules from `src/regex.rules.json`.

4. **File filtering is non-trivial**: Summary files should typically be excluded. The regex pattern `^(?!.*summary).*\.pdf$` with flags `im` is the standard filter.

5. **Performance targets**: Parse single paystub in <2 seconds; handle 100+ batch efficiently (from REQUIREMENTS.md).

6. **Type safety is paramount**: Project uses strict TypeScript. All monetary values, dates, and fields must be properly typed and validated.

7. **PII Scrubbing**: Test fixtures use `--test:fixtures:scrub_pii` mode with Excel mapping files. The `excelTableDetection.ts` module provides reusable table detection for this.
