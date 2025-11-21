# PII Scrubbing Guide

## Overview

The PII scrubbing system allows you to safely create test fixtures from real paystub data by replacing personally identifiable information (PII) with sanitized values. The system uses an Excel file to define mappings between source (real) data and scrubbed (sanitized) data, then applies these mappings to JSON fixture files.

## Excel File Structure

### File Layout

The Excel file (`data/paystubs/pii-removal.xlsx`) contains PII scrubbing data for multiple paystubs. Each paystub section follows this structure:

```
Row N:   | Paystub File |
Row N+1: | [Paystub Filename] |
Row N+2: | (blank or metadata) |
Row N+3: | Original Paystub Info |
...      | (metadata rows) |
Row M:   | Source Data | | | ... | | PII Scrubbed Data |
Row M+1: | [Source values across columns A-M] | [Scrubbed values across columns N-Z] |
```

### Column Organization

- **Columns A-M** (13 columns): Source data (original/real values)
- **Columns N-Z** (13 columns): Scrubbed data (sanitized values)
- The scrubbed data mirrors the exact layout of the source data, offset by 13 columns

### Table Types in Excel

The Excel data contains two different table formats that match the paystub structure:

#### 1. Earnings Statement (Label-Value Pairs)
Labels appear immediately to the left of their values.

**Example:**
```
Row 140:
  Column J: "Net Pay"
  Column K: "4,980.96"
  
  Column W: "Net Pay"  (scrubbed section)
  Column X: "9,560.00" (scrubbed section)
```

This creates a mapping: `"4,980.96" => "9,560.00"` with field label `"Net Pay"`

#### 2. Other Tables (Direct Deposits, Earnings, Taxes, Deductions, Time Off)
Labels appear in the first column of each row, with values in subsequent columns.

**Example:**
```
Row 126:
  Column G: "BANK OF AMERICA, N.A."
  Column I: "C"
  Column J: "***6457"
  Column K: "4,980.96"
```

This creates a mapping: `"4,980.96" => "9,560.00"` with field label `"C"` (from the Type column)

### Excel Cell Values: Formatted vs Raw

**Critical Detail:** Excel stores numbers internally but displays them with formatting.

- **Raw value** (`cell.v`): `9560` (internal storage)
- **Formatted value** (`cell.w`): `"9,560.00"` (what you see in Excel)

The scrubbing system uses **formatted values** (`cell.w`) to match what appears in the actual PDF documents, ensuring correct replacement.

## How Mappings Are Created

### Mapping Structure

Each mapping consists of:
```typescript
{
  sourceValue: string,      // Original value (formatted)
  scrubbedValue: string,    // Replacement value (formatted)
  fieldLabel?: string,      // Context label (optional)
  excelTableContext?: string // Table name (Earnings | Taxes | Deductions | Time Off | Direct Deposits)
}
```

### Field Label Detection

For each value cell, the system looks 1-3 columns to the left to find a text label:

1. Check column immediately to the left (offset -1)
2. If no text found, check 2 columns left (offset -2)
3. If still no text, check 3 columns left (offset -3)
4. Use the first text value found that isn't a number

**Example from Row 140:**
- Value cell: Column K `"4,980.96"`
- Check Column J (offset -1): `"Net Pay"` ✓ (text found, use as label)

### Multiple Mappings for Same Value

The same source→scrubbed value pair can have **multiple mappings with different field labels**. This is intentional and critical for context-aware replacement.

**Example:** `"4,980.96" => "9,560.00"` appears with three different labels:
- `[Net Pay]` - From Earnings Statement row
- `[C]` - From Direct Deposits Type column
- `[Total Direct Deposits]` - From Direct Deposits total row

Each mapping is stored separately using a composite key: `source::scrubbed::fieldLabel`

### Table Context Tracking

In addition to field labels, mappings now include a column-derived `excelTableContext` to prevent cross-table collisions.

Why this matters:
- Some values (e.g. numeric amounts like `7.74`, `400.00`, `110.00`) appear in multiple tables (Earnings, Deductions, Time Off) in the same paystub.
- Earlier logic used a single row-level context which caused incorrect replacements (e.g. DENTAL INS amount failing to update, or SICK amounts ambiguously mapped).

How it works:
- Header cells (e.g. `Earnings`, `Time Off`, `Deductions`) are detected and a persistent column→table map is maintained.
- Each source column (A–M) is assigned a table when a header is found; this persists for subsequent data rows until another header overrides it.
- When creating a mapping, the system stores `excelTableContext` from the specific column, not just the last seen header.
- During scrubbing, a replacement is only applied when both `fieldLabel` (if present) AND `excelTableContext` match the active JSON traversal context.

Result:
- Precise replacements (e.g. `7.74` → `110.00` for `DENTAL INS` only inside Deductions table; `404.08` → `400.00` for SICK only inside Earnings rows).
- Eliminates false positives where the same number appears in multiple sections.

Interface Update:
```typescript
interface PiiScrubbingMapping {
  sourceValue: string;
  scrubbedValue: string;
  fieldLabel?: string;
  excelTableContext?: string; // Column-specific table origin
}
```

If you add new columns or rearrange tables in Excel:
1. Ensure each table still has a clear header cell.
2. Keep source vs scrubbed sections aligned (A–M vs N–Z).
3. Re-run scrubbing; column context will update automatically.

## Context-Aware Replacement

### How It Works

When scrubbing JSON files, the system tracks the **current field label context** as it traverses the data structure:

1. **Encounters a label**: `{str: "Net Pay"}` → sets `currentFieldLabel = "Net Pay"`
2. **Encounters a value**: `{str: "4,980.96"}`
   - Does NOT update `currentFieldLabel` (it's a formatted number, not a label)
   - Looks for mappings where:
     - `sourceValue === "4,980.96"` AND
     - `fieldLabel === "Net Pay"` (matches current context)
   - Finds: `"4,980.96" => "9,560.00" [Net Pay]` ✓
   - Skips: `"4,980.96" => "9,560.00" [C]` ✗ (wrong context)
   - Replaces: `"4,980.96"` → `"9,560.00"`

### Standalone Value Exception

For **short standalone values** (< 100 characters) that exactly match a mapping's source value, the system will apply the replacement **even if the field label doesn't match**. This handles cases like:

- Address components: `{str: "PO BOX 121270"}` appearing without adjacent label
- Account numbers: `{str: "***6457"}` in isolated cells
- Other short values that appear as standalone items

This prevents legitimate replacements from being skipped due to missing or mismatched context labels in the JSON structure.

### Field Label Tracking Rules

The system updates `currentFieldLabel` only for text values, NOT for:
- Plain numbers: `"123"`, `"456.78"`
- Formatted numbers: `"1,234.56"`, `"9,560.00"`
- Currency values: `"$123.45"`, `"-$45.00"`
- Percentages: `"12.5%"`
- Dates: `"01/15/2025"`

**Regex patterns used:**
- `/^[\d,.$%-]+$/` - Matches all numeric formats including commas, decimals, currency symbols
- `/^\d+\/\d+\/\d+$/` - Matches simple date formats

This prevents values from being mistakenly treated as field labels, which would break context matching.

## Usage

### Command Format

```bash
npm run dev -- \
  --test:fixtures:scrub_pii \
  --test:fixtures:scrub_pii_source "data/paystubs/pii-removal.xlsx" \
  --test:fixtures:scrub_pii_paystub "20250801 - Pay Statement - 20250713 - 20250726.PDF" \
  --test:fixtures:scrub_pii_target "fixtures/paystub_20250801.json"
```

### Complete Example Workflow

```bash
# 1. Copy the original fixture (with real PII) to working file
cp "fixtures/paystub_20250801 copy.json" "fixtures/paystub_20250801.json"

# 2. Run scrubbing
npm run dev -- \
  --test:fixtures:scrub_pii \
  --test:fixtures:scrub_pii_source "data/paystubs/pii-removal.xlsx" \
  --test:fixtures:scrub_pii_paystub "20250801 - Pay Statement - 20250713 - 20250726.PDF" \
  --test:fixtures:scrub_pii_target "fixtures/paystub_20250801.json"

# 3. Automatically generates:
#    - fixtures/paystub_20250801.json (scrubbed)
#    - fixtures/paystub_20250801.simplified.json (scrubbed + simplified)
```

### Verbose Mode

Add `--verbose` to see detailed replacement information:

```bash
npm run dev -- \
  --test:fixtures:scrub_pii \
  --test:fixtures:scrub_pii_source "data/paystubs/pii-removal.xlsx" \
  --test:fixtures:scrub_pii_paystub "20250801 - Pay Statement - 20250713 - 20250726.PDF" \
  --test:fixtures:scrub_pii_target "fixtures/paystub_20250801.json" \
  --verbose
```

Output shows:
- Number of mappings created
- Each mapping with its field label
- Replacement decisions (applied or skipped with reason)
- Field label context tracking

## Updating Scrubbed Data

To change scrubbed values:

1. Open `data/paystubs/pii-removal.xlsx`
2. Find the paystub section by searching for "Paystub File" header
3. Locate the value in the **Source Data** columns (A-M)
4. Update the corresponding value in the **PII Scrubbed Data** columns (N-Z)
5. Save the Excel file
6. Re-run the scrubbing command

The changes will be automatically applied when you regenerate the fixture files.

## Debug Tools

### View Excel Structure
```bash
node debug_excel.js "20250801 - Pay Statement - 20250713 - 20250726.PDF" "Net Pay"
```

Shows source and scrubbed values for cells containing "Net Pay", including raw and formatted values.

### View Specific Row
```bash
node debug_excel.js "20250801 - Pay Statement - 20250713 - 20250726.PDF" 140
```

Shows all cells in row 140 with their raw and formatted values.

## Troubleshooting

### Issue: Value Not Being Replaced

**Symptoms:** A value in the JSON remains unchanged even though a mapping exists in Excel.

**Common Causes:**

1. **Field label mismatch (context-sensitive values)**
   - Check verbose output: `[DEBUG] Skipped mapping: mapping.fieldLabel="X" currentFieldLabel="Y"`
   - The mapping exists but has a different field label than the context where it appears
   - **Note:** Short standalone values (< 100 chars) that exactly match will still be replaced
   - Check verbose output for: `[DEBUG] Allowing standalone exact match:` to confirm
   - Solution: Verify the Excel structure has the correct label adjacent to the value

2. **Formatted value mismatch**
   - Excel shows "9,560.00" but stores `9560` internally
   - Solution: The code uses `cell.w` to read formatted values automatically

3. **Value being treated as label**
   - The value "4,980.96" updates `currentFieldLabel` instead of being replaced
   - Check the regex patterns in the field label detection code
   - Should exclude: `/^[\d,.$%-]+$/` and `/^\d+\/\d+\/\d+$/`

### Issue: Multiple Unwanted Replacements

**Symptoms:** A value is replaced in places where it shouldn't be.

**Cause:** The value appears in multiple contexts but has only one mapping (or mappings without field labels).

**Solution:**
1. Create separate mappings with appropriate field labels for each context
2. Ensure the Excel structure has distinct labels for each table/section
3. The composite key `source::scrubbed::fieldLabel` allows multiple mappings

### Issue: Excel Changes Not Applied

**Cause:** Using raw values instead of formatted values.

**Solution:** Code must use `cell.w || cell.v` when reading Excel cells. Verify in the `parsePiiScrubbingExcel` function.

## Technical Implementation Notes

### Key Code Locations

- **Excel parsing:** `parsePiiScrubbingExcel()` function
- **JSON scrubbing:** `scrubJsonObject()` function
- **Mapping creation:** `addMapping()` helper function
- **Field label tracking:** Within `scrubJsonObject()` in both array and object processing

### Important Patterns

1. **Always use formatted values:** `cell.w || cell.v`
2. **Include field label in mapping key:** `${source}::${scrubbed}::${fieldLabel || ''}`
3. **Exclude numeric formats from labels:** `/^[\d,.$%-]+$/` pattern
4. **Context-aware matching:** Compare `mapping.fieldLabel` with `currentFieldLabel`

### Data Structures

```typescript
interface PiiScrubbingMapping {
  sourceValue: string;      // The original value to find
  scrubbedValue: string;    // The sanitized replacement value
  fieldLabel?: string;      // Context label for targeted replacement
}

interface PiiScrubbingData {
  mappings: PiiScrubbingMapping[];
}
```
