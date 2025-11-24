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

### Excel Row Regions (Per Paystub Section)

Each paystub section in the Excel file has distinct regions that map to different parts of the PDF:

| Region | Rows (relative) | Description | Table Detection |
|--------|-----------------|-------------|-----------------|
| Header | R111-R114 | Paystub filename and metadata | Ignored |
| Check Summary | R112-R113 | Small "tables" with Check Date and Voucher Number at top of PDF | Ignored (summary) |
| Direct Deposits Summary | R115-R119 | Duplicate Direct Deposits table for quick reference | Ignored (summary) |
| Earnings Statement Metadata | R128-R131 | Label-value pairs (Employee ID, Net Pay, Salary, etc.) | NOT a table - uses label-value parsing |
| Main Tables | R133+ | Earnings, Deductions, Taxes, Direct Deposits, Time Off | Full table detection |

**Important:** Table detection only activates for rows >= 132 (R133+). Earlier rows are treated as metadata/summaries to prevent:
- Summary table headers from persisting into unrelated rows
- Metadata label-value pairs from incorrectly inheriting table context

### Table Types in Excel

The Excel data contains different table formats that match the paystub structure:

#### 1. Earnings Statement (Horizontal Label-Value Pairs)
The Earnings Statement contains **multiple label-value pairs side-by-side on the same row**. Each value should be associated with its nearest label to the left, not the globally leftmost label.

**Example:**
```
Row 140 (Earnings Statement):
  Column J: "Net Pay"        Column K: "4,980.96"
  Column W: "Net Pay"        Column X: "9,560.00" (scrubbed)
  
Row y=500.76 (in PDF):
  x=30.024:  "Employee ID"   x=115.344: "500"
  x=442.368: "Voucher Number" x=553.608: "91786"
```

Mappings created:
- `"4,980.96" => "9,560.00"` with field label `"Net Pay"`
- `"500" => "500"` with field label `"Employee ID"`  
- `"91786" => "123"` with field label `"Voucher Number"` (NOT "Employee ID")

**Critical:** Each value gets the label immediately to its left, not the leftmost label on the row.

#### 2. Column-Based Layouts (Vertical Label-Value)
Some paystub sections have column headers above their values (like spreadsheet columns).

**Example:**
```
Row with headers (y=731.232):
  x=382.68: "Check Date"     x=518.4: "Voucher Number"
  
Row with values (y=719.28):
  x=382.68: "March 21, 2025" x=563.184: "91786"
```

Mapping created:
- `"91786" => "123"` with field label `"Voucher Number"` (column header above)

#### 3. Table Rows (Direct Deposits, Earnings, Taxes, Deductions, Time Off)
Labels appear in the first column of each table (which may not be column A if tables are side-by-side), with values in subsequent columns.

**Example:**
```
Row 126 (Direct Deposits table on right side):
  Column F: "Total Direct Deposits"  (first column of this table)
  Column G: "BANK OF AMERICA, N.A."
  Column I: "C"
  Column J: "***6457"
  Column K: "4,980.96"
```

This creates a mapping: `"4,980.96" => "9,560.00"` with field label `"Total Direct Deposits"` (from the first column of the table, NOT "C" which is just an intermediate column value)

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
  excelTableContext?: string // Table name (Earnings | Taxes | Deductions | Time Off | DirectDeposits)
}
```

### Field Label Detection (Excel Parsing)

For each value cell in Excel, the system identifies the appropriate field label using a **four-priority strategy**:

**PRIORITY 1: First text label in table row** (for data tables)
1. Determine which table the current column belongs to using the persistent column→table map
2. Search leftward from the current column toward the first column of the specific table
3. Find the first cell containing a text label (not numeric, not date, not empty)
4. Use that label as the field label (e.g., "Total Direct Deposits", "DENTAL INS", "REGULAR")

**Example - Deductions table:**
```
Row 134:  Col A: "DENTAL INS" | Col B: "7.74" | Col C: "15.48"
                 ^--- First text label found searching leftward from Col B or C
```

**PRIORITY 2: Leftward search for non-table cells**
1. If the cell is NOT in a detected table, search leftward from current column
2. Find the nearest text label in the same row
3. Use for standalone label-value pairs (e.g., "Net Pay" | "4,980.96")

**PRIORITY 3: Adjacent column fallback** (for tables without row labels)
1. If PRIORITY 1 finds no text label, check the column immediately to the left (col - 1)
2. Use that value if it contains text

**PRIORITY 4: Cell above** (lowest priority)
1. Only used if no leftward label is found
2. Check the cell directly above (same column, previous row)
3. Use for column-header style layouts (header row above data row)

**Why this matters:**
- **Side-by-side tables**: Tables like Direct Deposits (columns F-K) appear next to other data. The first column is F, not A.
- **Row labels within tables**: For tables like Deductions, the row label appears in the first column of that specific table, not necessarily column A.
- **Prevents incorrect labels**: Without this logic, intermediate column values or values from rows above would incorrectly override the proper row label.

**Critical: Map clearing at section boundaries**
The `persistentColumnTableMap` and `persistentColumnHeaderMap` are cleared at the start of each paystub section (when "Paystub File" header is detected) to prevent table headers from one section persisting into another.

### Field Label Tracking (JSON Scrubbing)

When scrubbing the JSON fixture, the system uses a **multi-function approach** to determine the correct field label for each value based on the paystub layout:

#### `isFieldLabel(value: string): boolean`

Determines if a value is a field label versus actual data by excluding:
- **Numeric formats**: `"4,980.96"`, `"$123.45"`, `"12.5%"`
- **Dates (numeric)**: `"01/15/2025"`, `"12/31/2024"`
- **Dates (text)**: `"March 21, 2025"`, `"August 15, 2025"`
- **Masked account numbers**: `"***6457"`, `"*** 6457"`

Returns `true` for text containing letters: `"Net Pay"`, `"Total Direct Deposits"`, `"401(k)"`, `"C"`

**Note:** This function identifies *potential* field labels. The coordinate-based functions (`getRowLabelFromCoordinates`, `getColumnHeaderFromCoordinates`) determine which specific label to use based on position. Single-letter values like "C" may pass this check but won't be used as row labels if a leftmost column value exists.

#### `getRowLabelFromCoordinates(items, targetIndex): string | undefined`

For table-based data and horizontal label-value pairs, finds the appropriate label by analyzing X/Y coordinates. **Priority function** - tried first.

Handles **three common layouts**:

**A. Table Rows (Leftmost Label)**
```
Direct Deposits table, row y=654.048:
  x=322.848: "Total Direct Deposits" (leftmost label)
  x=563.184: "4,980.96" (amount value)
→ Label for "4,980.96" = "Total Direct Deposits"
```

**B. Horizontal Label-Value Pairs (Nearest Left Label)**
```
Earnings Statement, row y=500.76:
  x=30.024:  "Employee ID" (label)
  x=115.344: "500" (value)
  x=442.368: "Voucher Number" (label)
  x=553.608: "91786" (value)
→ Label for "91786" = "Voucher Number" (nearest left, NOT "Employee ID")
```

**Process:**
1. Identifies table boundaries by detecting table headers (determines vertical Y range)
2. **Terminates table boundaries** when encountering section headers (e.g., "Earnings Statement", "Check Date", "Pay Period")
3. **Prevents boundary over-extension** by not extending tables across large Y-coordinate gaps (>50 pixels)
4. Uses **smallest-range matching** when multiple tables overlap - selects the most specific table
5. Groups columns within each table by X coordinate proximity (determines horizontal X range)
6. Finds items in the same row (within 2-pixel Y tolerance)
7. For each value, identifies the appropriate row label using this hierarchy:
   - **Step A**: Find the nearest label to the LEFT of the target value
   - **Step B**: Find labels in the same sub-table (within 100 pixels X-distance)
   - **Step C**: Return the leftmost label in that sub-table

**Critical Details:**
- **Table X range**: Determined by the leftmost and rightmost columns detected in the table
- **Row label selection**: Uses the leftmost item within the table's horizontal X range for that specific row
- **Side-by-side sub-tables**: When multiple label columns exist in the same row (e.g., "ER Cost of" at x=30 and "Vol Employee Life" at x=316), the system:
  1. Finds the nearest label to the left of the target value
  2. Identifies other labels in the same sub-table (within 100 pixels)
  3. Returns the leftmost label in that sub-table group
- **Overlapping text handling**: When multiple labels appear at nearly the same X,Y position (e.g., "Exempt Ti" obscured by "Other"), uses Y-distance as a tiebreaker to prefer the closest/visible label
- **Table boundaries are terminated** by section headers to prevent tables from expanding into non-table sections
- **Y-gap detection** prevents tables from extending through unrelated content (e.g., footer text 280 pixels away)
- **Smallest-range matching** handles edge cases where table boundaries overlap due to complex layouts
- **Table context persistence**: When scanning through items in an array, the system:
  1. Sets `currentTableContext` when a table header is detected (e.g., "Time Off", "Earnings")
  2. Clears `currentTableContext` when section terminators are detected (e.g., "Earnings Statement")
  3. Clears both `currentTableContext` and `lastFieldLabel` when an item is outside all table boundaries (determined by `getRowLabelFromCoordinates` returning `undefined`)
  4. This prevents footer text and other non-table content from incorrectly inheriting table context from earlier items
- Once set by coordinate-based detection, field labels are **not overridden** by subsequent `isFieldLabel()` checks during object traversal

#### `getColumnHeaderFromCoordinates(items, targetIndex): string | undefined`

For vertical label-value layouts where headers are side-by-side horizontally above their values. **Fallback function** - used when row labels aren't found.

```
Check Date          Voucher Number
March 21, 2025      91786
```

**Process:**
- Looks for items **above** the target (higher Y) with similar X coordinate (±50 pixels)
- When multiple candidates have the same Y distance, uses **X-distance as tiebreaker** to pick the closest horizontal match
- Returns the closest column header that qualifies as a field label

Example:
```
y=731.232: "Voucher Number" at x=518.4
y=719.280: "91786" at x=563.184
→ Label for "91786" = "Voucher Number"
```

**X-Distance Tiebreaker Example:**
When two column headers are on the same row (same Y distance) above a value:
```
y=731.232: "Check Date" at x=382.68    "Voucher Number" at x=518.4
y=719.280: "March 21" at x=382.68      "91786" at x=563.184
```
Both headers have Y-distance=11.952, but:
- "Check Date": X-distance=|563.184-382.68|=180.504
- "Voucher Number": X-distance=|563.184-518.4|=44.784 ✓ (closer)
→ "91786" gets label "Voucher Number", not "Check Date"

#### `getFieldLabelAbove(items, targetIndex): string | undefined`

For finding **arbitrary text labels** positioned above values, not limited to known column headers. Used when `getColumnHeaderFromCoordinates()` doesn't find a suitable header.

**Process:**
- Searches for items **above** the target (higher Y, within 20 pixels)
- Must be within **60 pixels X-distance** of the target
- Returns the closest text label (must pass `isFieldLabel()` check)
- Handles cases where labels are positioned directly above their values but aren't part of a table structure

**Example - Voucher Number in check header:**
```
y=731.232: "Voucher Number" at x=518.4  (label above)
y=719.280: "91786" at x=563.184         (value below)
```
→ `getFieldLabelAbove()` finds "Voucher Number" for value "91786"

**Why this is needed:**
Some PII values (like Voucher Number) appear multiple times in the PDF with the same label positioned above them, but not within a table structure. Without this function, only `getRowLabelFromCoordinates()` would be tried, which would fail to find the label since there's no row context.

**Example from Row 126 (Direct Deposits table starts at column F):**
- Value cell: Column K `"4,980.96"`
- Table context: DirectDeposits (columns F-K)
- First column of DirectDeposits: Column F `"Total Direct Deposits"` ✓ (use as label)
- NOT Column I `"C"` ✗ (this is just the account type, not the row label)

**Example from Row 140 (Earnings Statement):**
- Value cell: Column K `"4,980.96"`
- First column (J) is a label: `"Net Pay"` ✓ (use as label)

### Multiple Mappings for Same Value

The same source→scrubbed value pair can have **multiple mappings with different field labels**. This is intentional and critical for context-aware replacement.

**Example:** `"4,980.96" => "9,560.00"` appears with different labels:
- `[Net Pay]` - From Earnings Statement row
- `[Total Direct Deposits]` - From Direct Deposits total row
- `[REGULAR]` - From Direct Deposits REGULAR row

### Automatic Format Variations

For numeric values, the system automatically creates multiple format variations to ensure matches:

**Example:** Excel cell contains `"116.6"` → `"240.00"`

The system creates:
1. **Base mapping** (from Excel cell.w): `"116.6" => "240.00"`
2. **Formatted decimal mapping**: `"116.60" => "240.00"` (adds proper decimal places)
3. **Currency mapping**: `"$116.60" => "$240.00"`

This ensures the mapping works regardless of how the value appears in the PDF.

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

When scrubbing JSON files, the system uses a **four-pass replacement strategy** to apply the most accurate mapping:

**Pass 1: Field label + table context match** (highest priority)
- Requires both `fieldLabel` AND `excelTableContext` to match
- Example: `"39.30"` with label "GROUP TE" in Earnings table
- Applies: `"39.30" => "560.00" [GROUP TE] (Earnings)`
- Skips: `"39.30" => "120.00" (Deductions)` - wrong table

**Pass 2: Field label match only**
- Requires `fieldLabel` to match, ignores table context
- Used when table context is not available or ambiguous

**Pass 3: No field label (fallback)**
- Applies mappings without field labels
- Only if no **applicable** labeled mappings exist for this value in the current context
- "Applicable" means not excluded by table context mismatch
- Example: If "39.30" has labeled mapping for Earnings but we're in Deductions, the unlabeled Deductions mapping can apply
- This allows same values in different tables to have different scrubbed values

**Pass 4: Standalone exact match**
- For small values (< 100 chars) that match exactly
- Applied even if field label doesn't match
- **CRITICAL**: Does NOT override table context mismatches
- Only applies when there's no table context, or contexts match
- Handles isolated values like addresses, account numbers that appear without context

### Table Context Detection

The system automatically detects table headers to set the current table context:

**Supported Table Contexts:**
- `TimeOff` - Triggered by: "Time Off", "Available", "Plan Year"
- `Earnings` - Triggered by: "Earnings", "Rate", "Hours"
- `Deductions` - Triggered by: "Deductions"
- `Taxes` - Triggered by: "Taxes"
- `DirectDeposits` - Triggered by: "Direct Deposits", "Bank Name", "Direct Deposit Voucher"

**Table Boundary Termination:**
Tables are explicitly terminated when section headers are encountered:
- "Earnings Statement" - Ends current table, begins non-table section with horizontal label-value pairs
- "Check Date" - Ends current table, begins column-based layout section
- "Pay Period" - Ends current table

**Table Boundary Extension with Y-Gap Detection:**
Once a table header is detected, the table boundary extends to include nearby items, but with constraints:
- **Y-gap limit**: Table boundaries will NOT extend across gaps larger than 50 pixels
- **Rationale**: Large Y gaps (e.g., 280 pixels from last table row to footer) indicate separate document sections
- **Example**: Time Off table at y=306-342 will not extend down to footer text at y=26 (gap of 280 pixels)

**Table Context Persistence:**
Once a table header is detected, `currentTableContext` is set and persists until either:
1. A new table header is encountered (switches to new table)
2. A section header is encountered (ends table context)
3. An item is detected outside all table boundaries (context cleared for non-table content)

**Table Context Clearing for Non-Table Content:**
When processing items in an array, the system checks if each item falls within detected table boundaries:
- Calls `getRowLabelFromCoordinates()` to determine if item is in a table
- If no row label is found (returns `undefined`), the item is outside all table boundaries
- Both `currentTableContext` and `lastFieldLabel` are cleared
- This prevents footer text, page headers, and other non-table content from inheriting context from previous table rows
- Example: Footer at y=26.568 is 280 pixels below last Time Off row, gets `undefined` from table detection, context cleared

**Overlapping Table Handling:**
When multiple table boundaries overlap a target Y coordinate (due to complex layouts):
- **Smallest-range matching**: Selects the table with the smallest Y-range (most specific)
- **Example**: If Taxes table (range 53 pixels) and TimeOff table (range 315 pixels) both contain y=306.216, Taxes wins as more specific

This prevents tables from expanding indefinitely through non-table sections. For example, the DirectDeposits table will not extend into the Earnings Statement section below it, ensuring correct label detection for horizontal label-value pairs. Similarly, the Time Off table will not extend into footer text, preventing incorrect table assignments.

### Example Traversal

**Scenario 1: Direct Deposits table row (coordinate-based detection)**
1. **Array-level processing**: Encounters row at y=674.784 with items:
   - x=322.848: `{str: "BANK OF"}` (leftmost)
   - x=379.008: `{str: "C"}` (account type)
   - x=464.904: `{str: "***6457"}` (account number)
   - x=554.184: `{str: "4,980.96"}` (amount)
2. **Coordinate detection**: `getRowLabelFromCoordinates()` identifies "BANK OF" as leftmost → sets `lastFieldLabel = "BANK OF"`
3. **Object-level processing**: 
   - Process "BANK OF" object: `isFieldLabel("BANK OF")` returns true, but `currentFieldLabel` already set → no override
   - Process "C" object: `isFieldLabel("C")` returns true, but `currentFieldLabel` already set → no override ✓
   - Process "4,980.96" object: Uses `currentFieldLabel = "BANK OF"` ✓
   - **Pass 1** finds: `"4,980.96" => "9,560.00" [BANK OF AMERICA, N.A.] (DirectDeposits)` (Excel has full bank name)
   - Actually matches via Pass 2 or Pass 4 with partial name match
   - Replaces: `"4,980.96"` → `"9,560.00"`

**Scenario 2: Earnings Statement horizontal pairs (coordinate-based detection)**
1. **Section header encountered**: `{str: "Earnings Statement"}` → terminates any active table context
2. **Array-level processing**: Encounters row at y=500.76 with items:
   - x=30.024: `{str: "Employee ID"}` (label)
   - x=115.344: `{str: "500"}` (value)
   - x=442.368: `{str: "Voucher Number"}` (label)
   - x=553.608: `{str: "91786"}` (value)
3. **Coordinate detection for "91786"**: 
   - `getRowLabelFromCoordinates()` detects no active table (table context was terminated)
   - Falls through to horizontal label-value pair logic
   - Finds labels in same row: "Employee ID" at x=30.024, "Voucher Number" at x=442.368
   - Target is at x=553.608, filters to labels left of target
   - Sorts by distance: "Voucher Number" (dist=111px) closer than "Employee ID" (dist=523px)
   - Sets `lastFieldLabel = "Voucher Number"`
4. **Object-level processing**: 
   - Process "91786" object: Numeric value, doesn't override field label
   - **Pass 1** checks: `sourceValue === "91786"` AND `fieldLabel === "Voucher Number"` AND `excelTableContext === "DirectDeposits"`
   - Finds: `"91786" => "123" [Voucher Number] (DirectDeposits)` ✓
   - Replaces: `"91786"` → `"123"`

**Critical:** Without the "Earnings Statement" termination logic, this row would be incorrectly classified as part of the DirectDeposits table (which appears earlier in the document), causing "91786" to use "Employee ID" as the row label instead of "Voucher Number".

**Scenario 3: GROUP TE in Earnings table (fallback isFieldLabel detection)**
1. **Array-level processing**: No clear table structure, coordinate detection returns undefined
2. **Object-level processing**: Falls back to simple `isFieldLabel()` checks
   - Encounters: `{str: "GROUP TE"}` → `isFieldLabel("GROUP TE")` returns true → sets `currentFieldLabel = "GROUP TE"`
   - Encounters: `{str: "39.30"}` → `isFieldLabel("39.30")` returns false → keeps `currentFieldLabel = "GROUP TE"`
   - **Pass 1** checks: `sourceValue === "39.30"` AND `fieldLabel === "GROUP TE"` AND `excelTableContext === "Earnings"`
   - Finds: `"39.30" => "560.00" [GROUP TE] (Earnings)` ✓
   - Replaces: `"39.30"` → `"560.00"`
   - **Pass 3** checks if applicable labeled mappings exist:
     - Finds `"39.30" => "560.00" [GROUP TE] (Earnings)` but it's Earnings table (excluded by context mismatch)
     - No applicable labeled mappings, so Pass 3 proceeds
     - Finds: `"39.30" => "120.00" (Deductions)` ✓ (no field label, correct table context)
   - Replaces: `"39.30"` → `"120.00"`

**Scenario 3: Account number in Direct Deposits table**
1. **Encounters table header**: `{str: "Direct Deposits"}` → sets `currentTableContext = "DirectDeposits"`
2. **Encounters bank name**: `{str: "BANK OF AMERICA, N.A."}` → sets `currentFieldLabel = "BANK OF AMERICA, N.A."` (text, passes `isFieldLabel()`)
3. **Encounters account type**: `{str: "C"}` → sets `currentFieldLabel = "C"` (text, passes `isFieldLabel()`)
4. **Encounters account number**: `{str: "***6457"}`
   - Does NOT update `currentFieldLabel` (masked account pattern, fails `isFieldLabel()`)
   - `currentFieldLabel` remains "C"
   - **Pass 1** checks: `sourceValue === "***6457"` AND `fieldLabel === "C"` AND `excelTableContext === "DirectDeposits"`
   - Finds: `"***6457" => "***4567" [C] (DirectDeposits)` ✓
   - Replaces: `"***6457"` → `"***4567"`

Without the masked account number exclusion in `isFieldLabel()`, "***6457" would incorrectly become the `currentFieldLabel`, causing the mapping to fail because the Excel mapping has fieldLabel="C", not "***6457".

### Exact Match Requirement for `str` Fields

**Critical behavior:** For `str` fields in JSON, replacements only occur when the **entire trimmed value matches exactly**.

**Why this matters:**
- Prevents substring matches that would corrupt values
- Example: If Excel has mapping `"116.6" => "240.00"` and PDF has `"116.60"`:
  - ❌ **Without exact match**: Regex matches "116.6" inside "116.60", replaces it with "240.00", leaves trailing "0" → `"240.000"` (WRONG)
  - ✅ **With exact match**: Only replaces if entire value is "116.6", so "116.60" is skipped (unless there's a "116.60" mapping)

**Solution:** The system automatically creates formatted decimal mappings:
- When Excel has `"116.6"`, it creates both:
  - `"116.6" => "240.00"` (from Excel cell.w)
  - `"116.60" => "240.00"` (formatted with 2 decimals using `formatNumberWithCommas`)
- This ensures values match regardless of decimal place variations

**Important:** If Excel contains an explicit value (e.g., "117.90" => "1.00"), the system will NOT create a conflicting formatted mapping from a similar value (e.g., "117.9" formatted to "117.90"). Explicit Excel mappings always take precedence over auto-generated formatted variants.

#### Combined Values with Spaces

**Critical:** When the PDF contains multiple values combined in a single string with spaces, you MUST include the exact combined string in the Excel file.

**Example:**
- PDF contains: `"2606316 91786 82725"` (employee ID, voucher number, and another ID combined)
- Individual mappings exist: `"2606316" => "500"`, `"91786" => "123"`, `"82725" => "55555"`
- ❌ **Without combined mapping**: The string remains unchanged because exact match fails
- ✅ **With combined mapping**: Excel must include: `"2606316 91786 82725" => "500 123 55555"`

**Why this happens:**
- `str` fields require exact match of the entire value
- Substring replacements don't apply to prevent corruption
- Each unique combination in the PDF needs its own mapping

**Best Practice:** 
- Review the raw PDF JSON output to identify multi-value strings
- Add combined mappings to Excel for any space-separated values
- Test fixtures to ensure all combined values are scrubbed

**For `text` fields:** Substring matching is still allowed (needed for large text blocks containing multiple values)

### Standalone Value Exception

For **short standalone values** (< 100 characters) that exactly match a mapping's source value, the system will apply the replacement **even if the field label doesn't match**. This handles cases like:

- Address components: `{str: "PO BOX 121270"}` appearing without adjacent label
- Bank names: `{str: "BANK OF AMERICA, N.A."}` in isolated cells
- Other short text values that appear as standalone items

**CRITICAL:** This exception does NOT apply to simple numeric values (numbers, currency, percentages) to prevent ambiguous replacements. For example:
- ❌ `"24.00"` will NOT use standalone exception (too ambiguous - could be in Jury Duty or Other contexts)
- ✅ `"PO BOX 121270"` WILL use standalone exception (specific address text)

This prevents common numeric values from being incorrectly replaced when they appear in different contexts with different meanings (e.g., "24.00" in Jury Duty vs Other in Time Off table).

**Note:** This exception still requires exact value matching for `str` fields and respects table context boundaries.

This prevents legitimate replacements from being skipped due to missing or mismatched context labels in the JSON structure.

### Field Label Tracking Rules

The system uses two centralized functions to correctly identify field labels in tables:

#### 1. `isFieldLabel()` - Distinguishes Labels from Data

Determines if a VALUE is a field label (text descriptor) or actual data. This function is used consistently throughout Excel parsing and JSON scrubbing to prevent data values from being treated as labels.

**Values that are NOT field labels (excluded patterns):**
- Plain numbers: `"123"`, `"456.78"`
- Formatted numbers: `"1,234.56"`, `"9,560.00"`
- Currency values: `"$123.45"`, `"-$45.00"`
- Percentages: `"12.5%"`
- Dates: `"01/15/2025"`
- Masked account numbers: `"***6457"`, `"*** 6457"` (asterisks + digits)

**Values that ARE field labels:**
- Text with letters: `"Net Pay"`, `"Total Direct Deposits"`, `"Federal Tax"`
- Mixed alphanumeric: `"401(k)"`, `"W-2"`, `"GROUP TE"`

**Implementation:**
```typescript
function isFieldLabel(value: string): boolean {
    if (!value) return false;
    
    // Exclude numeric formats
    if (value.match(/^[\d,.$%-]+$/)) return false;
    
    // Exclude dates (MM/DD/YYYY)
    if (value.match(/^\d+\/\d+\/\d+$/)) return false;
    
    // Exclude masked account numbers (asterisks + digits)
    if (value.match(/^\*+\s*\d+$/)) return false;
    
    // Everything else is likely a field label
    return true;
}
```

#### 2. `getRowLabelFromCoordinates()` - Identifies Row Labels in Tables

Determines WHICH label in a table row should be used as the row label. In table rows with multiple text values (e.g., "BANK OF AMERICA, N.A.", "C", "***6457"), only the text from the **leftmost column of that specific table** should be the row label.

**Why this is needed:**
- Multiple side-by-side tables (Direct Deposits on right, other data on left)
- Row can have multiple text values in different columns
- Only the leftmost text of THAT table should be the row label
- Example: In Direct Deposits row with "BANK OF AMERICA, N.A." (x=322) and "C" (x=379), the row label should be "BANK OF AMERICA, N.A.", not "C"

**How it works:**
1. Builds table boundaries by detecting table headers (Y coordinate ranges for each table)
2. Determines which table an item belongs to based on its Y coordinate
3. Analyzes X coordinates to identify columns within that table (groups X values within 20 pixels)
4. Finds all text items in the same row (within 2 pixels Y tolerance)
5. Sorts by X coordinate (leftmost first), then by Y distance (closest to target)
6. Returns the text from the leftmost column that is closest in Y distance

**Row matching tolerance:**
- Uses 2-pixel Y tolerance to catch items on the same row
- Secondary Y-distance sort handles overlapping cases (e.g., multi-line text near total rows)
- Example: If "N.A" (y=654.912) and "Total Direct Deposits" (y=653.904) both match X coordinate, selects the one closest to target Y (654.048)

**Example:**
```
Direct Deposits table row at Y=674.784:
  x=322.848: "BANK OF AMERICA, N.A."  ← Row label (leftmost)
  x=379.008: "C"                       ← Account type (middle column)
  x=464.904: "***6457"                 ← Account number (excluded by isFieldLabel)
  x=554.184: "4,980.96"                ← Amount (numeric, excluded by isFieldLabel)

getRowLabelFromCoordinates() returns: "BANK OF AMERICA, N.A."

Total row at Y=654.048:
  x=322.848, y=653.904: "Total Direct Deposits"  ← Row label (closest Y: 0.144 pixels)
  x=322.848, y=654.912: "N.A"                    ← Farther away (0.864 pixels)
  x=557.568, y=654.048: "4,980.96"               ← Target item

getRowLabelFromCoordinates() returns: "Total Direct Deposits" (same X, closer Y)
```

This prevents values from being mistakenly treated as field labels, which would break context matching. For example:
- Without `isFieldLabel()`: `"***6457"` would be treated as a field label
- Without `getRowLabelFromCoordinates()`: `"C"` would be used as the row label instead of "BANK OF AMERICA, N.A."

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

#### Generating Test Fixtures with PII Scrubbing

```bash
# Generate all test fixtures (JSON + tables.txt) with PII scrubbing in one command
npm run dev -- \
  --file "data/paystubs/20250815 - Classy - Pay Statement - 20250727 - 20250809.PDF" \
  --test:fixtures:generate \
  --test:fixtures:scrub_pii_source "data/paystubs/pii-removal.xlsx"

# Automatically generates (in correct order):
#    1. fixtures/paystub_20250815.json (raw PDF data)
#    2. Scrubs the JSON file with PII mappings
#    3. fixtures/paystub_20250815_tables.txt (generated from scrubbed JSON)
#    4. fixtures/paystub_20250815.simplified.json (scrubbed + simplified)
```

**Important:** The tables.txt file is generated **after** the JSON is scrubbed, ensuring consistency between files. Previously, both files were scrubbed independently which could lead to inconsistencies.

#### Scrubbing Existing Fixtures

```bash
# If you already have a fixture and just want to scrub it
npm run dev -- \
  --test:fixtures:scrub_pii \
  --test:fixtures:scrub_pii_source "data/paystubs/pii-removal.xlsx" \
  --test:fixtures:scrub_pii_paystub "20250801 - Pay Statement - 20250713 - 20250726.PDF" \
  --test:fixtures:scrub_pii_target "fixtures/paystub_20250801.json"

# Automatically generates:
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
5. **Important:** If the PDF contains combined values with spaces (e.g., `"2606316 91786 82725"`), add the exact combined string as a separate row with the combined scrubbed values (e.g., `"500 123 55555"`)
6. Save the Excel file
7. Re-run the scrubbing command

The changes will be automatically applied when you regenerate the fixture files.

### Identifying Combined Values

To find combined values that need Excel mappings:

1. Generate unscrubbed raw PDF JSON: `npm run dev -- --file "paystub.PDF" --output:raw_pdf --output:file raw.json`
2. Search for `"str"` fields containing multiple space-separated values
3. Add each unique combination to the Excel file as a single row
4. Ensure the scrubbed value also maintains the space-separated format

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
   - A value like "4,980.96" or "***6457" incorrectly updates `currentFieldLabel` instead of being replaced
   - This indicates the `isFieldLabel()` function needs to exclude this pattern
   - Current exclusions: numeric formats (`/^[\d,.$%-]+$/`), dates (`/^\d+\/\d+\/\d+$/`), masked accounts (`/^\*+\s*\d+$/`)
   - Solution: Verify the value matches one of these patterns, or add a new pattern to `isFieldLabel()`

4. **Wrong column being used as row label**
   - Example: "C" (account type) used as row label instead of "BANK OF AMERICA, N.A." (bank name)
   - This indicates `getRowLabelFromCoordinates()` is not correctly identifying the leftmost column
   - Check verbose output: `currentFieldLabel="C"` should be `currentFieldLabel="BANK OF AMERICA, N.A."`
   - Possible causes:
     - Table boundaries not correctly detected (check Y coordinate ranges)
     - Column grouping too aggressive (check X coordinate tolerance of 20 pixels)
     - Row matching tolerance too loose or too tight (currently 2 pixels)
     - Multiple items with same X not sorted by Y distance (should use secondary sort)
   - Solution: Add debug logging to `getRowLabelFromCoordinates()` to trace table/column detection

5. **Wrong row label when multi-line text is nearby**
   - Example: "N.A" (from "BANK OF AMERICA, N.A.") used instead of "Total Direct Deposits"
   - Occurs when multi-line text has one line close to a different row
   - Current fix: 2-pixel Y tolerance + secondary Y-distance sort
   - If "N.A" (y=654.912) and "Total Direct Deposits" (y=653.904) both at x=322.848, picks closer one to target
   - Solution: Ensure row matching sorts by X first (leftmost), then by Y distance (closest)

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

- **Field label detection:** `isFieldLabel()` function - centralized logic to distinguish labels from data values
- **Row label detection:** `getRowLabelFromCoordinates()` function - finds leftmost text in table row using X/Y coordinates
- **Excel parsing:** `parsePiiScrubbingExcel()` function - uses column indices to find first column of table
- **JSON scrubbing:** `scrubJsonObject()` function - processes both arrays (with coordinates) and objects (sequential)
- **Mapping creation:** `addMapping()` helper function
- **Field label tracking:** Within `scrubJsonObject()` in both array and object processing paths
- **Table context detection:** Within `scrubJsonObject()` for TimeOff, Earnings, Deductions, Taxes, DirectDeposits

### Important Patterns

1. **Always use formatted values:** `cell.w || cell.v` when reading Excel cells
2. **Include field label in mapping key:** `${source}::${scrubbed}::${fieldLabel || ''}`
3. **Use centralized label detection:** Call `isFieldLabel(value)` instead of duplicating regex patterns
4. **Use coordinate-based row labels:** Call `getRowLabelFromCoordinates(items, index)` in array processing to find the leftmost text in the row
5. **Y-distance sorting for row labels:** When multiple items at same X coordinate, sort by Y distance to pick closest match (handles multi-line text near other rows)
6. **Row matching tolerance:** Use 2-pixel Y tolerance to catch same-row items while excluding distant rows
7. **Context-aware matching:** Requires BOTH `mapping.fieldLabel === currentFieldLabel` AND `mapping.excelTableContext === currentTableContext` for Pass 1
8. **Table context persistence:** Once set by a header, `currentTableContext` persists until the next header is detected or item is outside all tables
9. **Standalone exception restrictions:** Exclude simple numeric values (`/^[\d,.$%-]+$/`) from standalone exception to prevent ambiguous replacements
10. **Generate tables.txt from scrubbed JSON:** Create the tables.txt file AFTER scrubbing the JSON to ensure consistency between files

### Fixture Generation Order

The test fixture generation follows a specific order to ensure consistency:

1. **Extract raw PDF data** → `paystub_YYYYMMDD.json` (unscrubbed)
2. **Scrub the JSON file** → `paystub_YYYYMMDD.json` (scrubbed in-place)
3. **Generate tables.txt from scrubbed JSON** → `paystub_YYYYMMDD_tables.txt`
4. **Generate simplified JSON** → `paystub_YYYYMMDD.simplified.json`

**Why this order matters:**
- The tables.txt file is generated using `processRawPdfPages()` which formats the JSON data into human-readable tables
- By generating it from the **already-scrubbed JSON**, the tables.txt automatically has correct scrubbed values
- This eliminates the need for separate scrubbing of tables.txt, preventing inconsistencies
- **Previous approach (buggy):** Generated both files from unscrubbed JSON, then scrubbed each separately, which could lead to different replacement results due to context differences between JSON and text file formats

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
