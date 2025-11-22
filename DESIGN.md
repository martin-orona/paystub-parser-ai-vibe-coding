# Paystub Parser Table Extraction Design

## Table Extraction Specification

This parser extracts structured tables from PDF paystubs using the following rules:

### General Table Structure
- Each table consists of:
  1. **Header row**: Bold text labels (e.g., 'Earnings', 'Taxes')
  2. **Header underline**: One or more horizontal lines directly below the header row, spanning the table width
  3. **Body rows**: All rows between the header underline and the next major horizontal line (footer)
  4. **Footer/summary underline**: Horizontal line below the last body row, above the summary
  5. **Summary row**: Bold text row below the footer line (e.g., 'Gross Earnings', 'Taxes')

### Extraction Algorithm
- Detect header by searching for a band of bold text matching known table labels
- Find underline rules (horizontal lines) at or just below the header Y position
- Use the X positions of underline rules to define table column boundaries
- Body rows are all text rows between the header underline and the next major horizontal rule (footer)
- The summary row is the first bold row below the footer line, matching the table's first column name
- Output includes visual separators:
  - `=` line after the header
  - `-` line before the summary row
  - Both lines match the width of the header line
- An empty line separates each table in the output

### Output Format
- Each table is output as pipe-delimited columns:
  - Example:
    ```
    Earnings | Rate | Hours | Amount | YTD
    ======================================
    ...body rows...
    --------------------------------------
    Gross Earnings |  | 80.00 | 8,120.84 | 28,402.92
    ```
- All columns are aligned by detected X positions
- Summary row label is always the first column (e.g., 'Gross Earnings', 'Taxes')

### Table-Specifics
- **Earnings Table**: Columns = ['Earnings', 'Rate', 'Hours', 'Amount', 'YTD']
- **Taxes Table**: Columns = ['Taxes', 'Amount', 'YTD']
- **Deductions Table**: Columns = ['Deductions', 'Amount', 'YTD']
- **Direct Deposits Table**: Columns = ['Direct Deposits', 'Type', 'Account', 'Amount']
- Side‑by‑side tables (Earnings vs Deductions) share overlapping Y ranges but are disambiguated by anchoring on the first column label's X position and only selecting header labels on the same row and to the right of that anchor.
- The algorithm is generic and can be extended to other tables with similar structure

## Table Boundary Detection Algorithm

This section describes the precise algorithm for determining table boundaries from PDF structure.

### Step 1: Find the Header Row (Bold Text)

Search for bold text items that form the table header. For example, the Earnings table header:

```json
[
  {
    "str": "Earnings",
    "x": 30.024,
    "y": 447.912,
    "fontName": "g_d0_f3",
    "width": 31.116109999999995,
    "height": 7.999,
    "fontSize": 7.999,
    "styleFamily": "serif",
    "isBold": false
  },
  {
    "str": "Rate",
    "x": 89.568,
    "y": 447.912,
    "fontName": "g_d0_f3",
    "width": 15.990000999999998,
    "height": 7.999,
    "fontSize": 7.999,
    "styleFamily": "serif",
    "isBold": false
  },
  {
    "str": "Hours",
    "x": 140.04,
    "y": 447.912,
    "fontName": "g_d0_f3",
    "width": 21.333333,
    "height": 7.999,
    "fontSize": 7.999,
    "styleFamily": "serif",
    "isBold": false
  },
  {
    "str": "Amount",
    "x": 177.12,
    "y": 447.912,
    "fontName": "g_d0_f3",
    "width": 27.9965,
    "height": 7.999,
    "fontSize": 7.999,
    "styleFamily": "serif",
    "isBold": false
  },
  {
    "str": "YTD",
    "x": 275.904,
    "y": 447.912,
    "fontName": "g_d0_f3",
    "width": 16.885889,
    "height": 7.999,
    "fontSize": 7.999,
    "styleFamily": "serif",
    "isBold": false
  }
]
```

### Step 2: Find the Footer/Summary Row (Bold Text)

Search for bold text items that match the table's first column name. For example, the Earnings table summary row:

```json
[
  {
    "str": "Gross Earnings",
    "x": 30.024,
    "y": 357.912,
    "fontName": "g_d0_f3",
    "width": 53.11335999999998,
    "height": 7.999,
    "fontSize": 7.999,
    "styleFamily": "serif",
    "isBold": false
  },
  {
    "str": "80.00",
    "x": 143.352,
    "y": 357.912,
    "fontName": "g_d0_f3",
    "width": 17.997749999999996,
    "height": 7.999,
    "fontSize": 7.999,
    "styleFamily": "serif",
    "isBold": false
  },
  {
    "str": "11,210.00",
    "x": 177.12,
    "y": 357.912,
    "fontName": "g_d0_f3",
    "width": 27.99649999999999,
    "height": 7.999,
    "fontSize": 7.999,
    "styleFamily": "serif",
    "isBold": false
  },
  {
    "str": "34,200.00",
    "x": 260.856,
    "y": 357.912,
    "fontName": "g_d0_f3",
    "width": 31.995999999999988,
    "height": 7.999,
    "fontSize": 7.999,
    "styleFamily": "serif",
    "isBold": false
  }
]
```

**Note**: The Time Off table does not have a summary row or footer rule.

### Step 3: Find the Header Rules (Horizontal Lines)

Header rules are horizontal lines that:
- Share the same Y position as the header row (within tolerance)
- Start at the X position of their respective columns
- Have width matching their column width

For example, the Earnings table header rules:

```json
[
  {
    "y": 447.912,
    "x1": 30.024,
    "x2": 89.568
  },
  {
    "y": 447.912,
    "x1": 89.568,
    "x2": 140.04
  },
  {
    "y": 447.912,
    "x1": 177.12,
    "x2": 275.904
  }
]
```

### Step 4: Determine Y Boundaries

**Top boundary**: Calculated from the first header text item:
```
topY = headerY + headerHeight
```
For example: `topY = 447.912 + 7.999 = 455.911`

**Bottom boundary**: Determined by the footer/summary row's Y position:
```
bottomY = summaryRowY
```
For example: `bottomY = 357.912`

### Step 5: Determine X Boundaries

**Left boundary**: The X position of the leftmost header text item.
```
tableX1 = leftmostHeaderItem.x
```
For example: `tableX1 = 30.024`

**Right boundary**: The X position plus width of the rightmost header text item, plus tolerance.
```
tableX2 = (rightmostHeaderItem.x + rightmostHeaderItem.width) + tolerance
```

For example, given the YTD header:
```json
{
  "str": "YTD",
  "x": 275.904,
  "width": 16.885889
}
```

The calculated boundary is:
```
tableX2 = 275.904 + 16.885889 + tolerance
       = 292.789889 + tolerance
```

**Tolerance**: A configurable buffer (default: 5 pixels) is added to accommodate data values that extend slightly beyond the header label due to:
- Font kerning differences between header and data fonts
- Alignment variations between rows
- PDF rendering precision

This tolerance is controlled by the `--parsing:table_content_boundary_tolerance` CLI option.

With the default 5-pixel tolerance:
```
tableX2 = 292.789889 + 5 = 297.789889
```

This ensures that data items positioned slightly beyond the header (e.g., "1,650.00" at x=278.856) are correctly included in the table.

## Implementation Notes
- Bold text is detected by PDF font name (inferred from header row)
- Horizontal rules are detected from PDF drawing operators (rectangles with small height, large width)
- Y-coordinates are bottom-up (PDF standard)
- The parser is robust to small Y-offsets between header text and underline rules
- Only rows between header underline and footer are included as body rows (header text is excluded)
- The summary row is always the first bold row below the footer line
- Output is suitable for both human inspection and further structured parsing
 - For side-by-side tables, the header detection collects all occurrences of known labels in a vertical band, selects the topmost occurrence of the first column (anchor), then filters other labels to those within ±2px Y and to the right of the anchor X; this prevents cross-contamination of adjacent tables.

### How table width is derived from the header underline

To support any number of side-by-side tables on the same horizontal band, the table X bounds are determined directly from the header underline rules:

1. Collect horizontal rules whose Y is within 15 units below the detected header band.
2. Group rules by Y (within 1 unit) to find candidate header-underline rows.
3. Choose the Y-row with the greatest total horizontal coverage (sum of segment widths).
4. Sort the rules at that Y by x1 and merge only truly adjacent segments (gap ≤ 3 units) into contiguous spans.
5. Compute the span that overlaps the header labels’ X range [minX, maxX] to produce the table bounds [tableX1, tableX2]. For rows containing multiple tables, use table-keyword anchors (see below) to isolate the correct span.
6. Use [tableX1, tableX2] consistently for:
  - Filtering which text items belong to the table
  - Searching for the body-end (footer) rule below the body
  - Finding the bold summary row immediately below the footer

This approach generalizes cleanly to N side-by-side tables. Each table's header labels align to their own underline spans, so the derived X bounds isolate each table without assumptions about how many neighbors exist.

### Generic table discovery (no hardcoded names)

The parser auto-discovers tables without predefining table names or columns by combining structural cues and lightweight semantics:

- Header candidate: a horizontal row of text with underline rules within 15 units below it, and at least two underline segments overlapping the row’s X range.
- Table width consistency: derive the table’s [X1, X2] from the underline segments that overlap the header text; validate that at least one body row exists 10–50 units below within this X range.
- Vertical spacing heuristic: prefer rows with more whitespace above than the spacing to the next body row (tables have space around them, tighter spacing within them).
- Content sanity: reject headers where more than 30% of labels are numeric, and ensure the first column label is non-numeric.
- Precise Y matching: when collecting header labels, only accept items at the underline Y (±0.5 units) to avoid mixing nearby rows.

#### Side-by-side tables on the same Y

When a single horizontal band contains multiple tables (e.g., Earnings and Deductions), the algorithm prevents accidental merging by:

- Detecting known table anchor keywords when present (e.g., "Earnings", "Deductions", "Taxes", "Direct Deposits").
- Splitting underline segments by the X position of these anchors; each anchor defines a candidate table span.
- If only one anchor is present (e.g., "Direct Deposits" on the right while a left band contains data from another table), filter underline rules to those near the anchor’s X (e.g., startX − 50 to startX + 300) instead of taking all rules at that Y band.
- Using the resulting span to collect only header labels whose X falls inside the table bounds.

These steps respect the fact that there is meaningful horizontal space around tables, which is often greater than the spacing within a table’s columns.

### Summary row detection and labeling

- The footer rule (body end) is detected below the body based on full-width horizontal coverage within the table’s X bounds.
- The summary row is the first bold row at or below the footer. To disambiguate generic names versus specific labels, the algorithm:
  - Searches for bold items containing the table’s first-column name (case-insensitive),
  - Prefers longer matching text (e.g., "Gross Earnings" over "Earnings", "Total Direct Deposits" over "Direct Deposits").
- The renderer preserves the actual summary label text extracted from the PDF; it no longer overwrites the leftmost cell with a generic table name.

### Header Content Filtering

Paystubs may contain duplicate table structures in the header area (above the main content). For example, Direct Deposits information may appear twice:
1. In the header section (check stub area)
2. In the main content area (earnings statement)

To prevent confusion and ensure we extract the correct table, the parser filters out all items above the "Non Negotiable" marker:
- Search for text items containing "non negotiable" (case-insensitive)
- If found, set a content boundary at `markerY - 10` units
- Only process items with Y < contentBoundary (below the marker in PDF coordinates)
- This ensures tables in the header area are ignored

### Adaptive Body Boundary Handling

Tables have different structures for their last body row and summary row:

1. **Data row at footer Y** (Earnings, Taxes, Deductions):
   - The last data row (e.g., "SICK", "SS", "Vol Employee Life") is positioned AT the footer rule Y
   - These items use regular (non-bold) font
   - Should be included in the body rows

2. **Summary row at footer Y** (Direct Deposits):
   - The summary row (e.g., "Total Direct Deposits") is positioned AT the footer rule Y
   - These items use bold font (matching header font)
   - Should be excluded from body rows and displayed after the footer separator

**Algorithm**: When setting the body bottom boundary (prioritized in this order):
1. **First, search for bold summary rows with wide range** (HIGHEST PRIORITY): Search for rows between the header and up to 120px below it that are bold AND contain the table's first column name (e.g., "Gross Earnings", "Total Direct Deposits"). This search happens BEFORE evaluating horizontal rules to prevent intermediate rules from blocking the summary detection. If found, use that row's Y position as the body boundary.
2. **If no summary row found, identify footer/separator rules**: Look for full-width horizontal rules below the header that may separate body from summary
   - Prefer rules with bold text matching the table name below them
   - Use the bottommost full-width rule if no bold text match found
3. **With footer rule found, check items AT the footer rule Y**: 
   - If bold items present: `bodyBottomY = footerY` (excludes items at footer Y)
   - If no bold items: `bodyBottomY = footerY - 1` (includes items at footer Y)
4. **If no end rule found**: Use next table header boundary (if vertically stacked), or conservative default (headerY - 20)

This approach handles tables where the summary row appears without a horizontal rule separator, preventing data rows from bleeding into the summary section.

**Table Discovery**: The generic discovery algorithm marks Y positions as "used" (to prevent duplicate detection within 20px tolerance) ONLY when a table is successfully discovered. This prevents false-positive blocking where processed non-table rows would incorrectly prevent nearby actual table headers from being discovered.

### Empty Table Handling and Cross-Table Boundary Prevention

When a table has no body rows (e.g., a Deductions table showing only "No Deductions") and no footer rule, special logic prevents the parser from incorrectly including content from the next table below.

**Problem**: Without a footer rule to mark the end of an empty table, the boundary detection could mistakenly use a footer rule from a different table further down the page. For example:

```
Deductions table header (y=447.91)
  "No Deductions" row (y=429.91)
  [no footer rule here]
Direct Deposits table header (y=409.10)  ← Should be the boundary
  BANK OF AMERICA row (y=400.10)
  Direct Deposits footer rule (y=391.10)  ← Was being used incorrectly
```

Without protection, the parser would find the rule at y=391.10 and include everything from y=391.10 to y=447.91, capturing the Direct Deposits header and data rows within the Deductions table.

**Solution**: Before searching for footer rules, detect if another table header exists below the current table:

1. **Search for next table header**: Look for bold text items below the current header that match known table keywords ('Earnings', 'Deductions', 'Taxes', 'Direct Deposits', 'Time Off')
   - **Critical**: Only match tables that are **vertically stacked** (same X range), not side-by-side tables
   - Check if `headerItemX` is within ±50px of `currentTableX1` to ensure vertical alignment
   - This prevents side-by-side tables (e.g., Deductions at same Y as Earnings) from being used as boundaries
2. **Limit footer rule search**: Only consider footer rules ABOVE the next table header (filter: `r.y > nextTableHeaderY`)
3. **Use next header as boundary**: If no footer rule is found AND a next table header exists, set `bodyBottomY = nextTableHeaderY + 5` to establish a boundary just above the next table
4. **Conservative fallback**: If no footer rule AND no next header found, use `bodyBottomY = headerY - 20` as a conservative default

This ensures that:
- Empty tables don't bleed into subsequent tables
- Footer rules are only used when they actually belong to the current table
- Table boundaries remain clean even when structural markers (footer rules, summary rows) are absent

**Implementation**: Added in `findTableOnPage()` function, lines 750-765 and 880-897 in `src/parser.ts`.

### Recent Improvements (2025-11)

#### Row-Height-Based Table Boundary Detection

**Problem**: Tables sometimes lack clear footer rules, or multiple tables are positioned close together. The previous approach relied primarily on horizontal rules, which could lead to incorrect boundaries when:
- Empty tables had no footer rule (e.g., "No Deductions")
- Tables were vertically stacked with minimal spacing
- Footer rules were ambiguous or belonged to adjacent tables

**Solution**: Implemented adaptive row-height-based gap detection (lines 833-920 in `src/parser.ts`):

1. **Calculate median row gap**: Analyze spacing between all rows within the table's X range
2. **Set threshold**: Use 1.2× the median gap as the minimum spacing for a table boundary
3. **Find boundary**: Scan for the first gap meeting or exceeding the threshold
4. **Fallback logic**: If no significant gap found, use next table header or conservative default

This approach is more robust than rule-based detection because it adapts to the document's natural spacing patterns.

```typescript
// Calculate median row gap
const medianRowGap = rowGaps[Math.floor(rowGaps.length / 2)];
const minGapForTableBoundary = medianRowGap * 1.2;

// Find first gap >= threshold
for (let i = 0; i < allRowsBelow.length - 1; i++) {
    const gap = allRowsBelow[i].y - allRowsBelow[i + 1].y;
    if (gap >= minGapForTableBoundary) {
        boundaryRowIndex = i;
        break;
    }
}
```

**Benefits**:
- Correctly handles tables without footer rules
- Prevents content mixing between vertically stacked tables
- Adapts to different document layouts and spacing conventions

#### Summary Row Search Constraint

**Problem**: Summary rows were sometimes incorrectly selected from the next table's header when searching below the table boundary. For example, the "Deductions" header from the table below could be selected as the summary row for the "Earnings" table above it.

**Solution**: Constrained summary row search to within the table body boundaries (lines 967-1000 in `src/parser.ts`):

```typescript
// Search within table body only, not below boundary
const withinBody = (it: Item) => 
    it.x >= h.tableX1 - 2 && it.x <= h.tableX2 + 2 && 
    it.y > h.bodyBottomY && it.y < h.bodyTopY;
const candidateSummaryRows = groupByY(items.filter(withinBody), 4)
    .filter(r => r.items.some(it => it.fontName === h.boldFont));
```

**Key change**: Changed from searching below boundary (`y <= bodyBottomY + 2`) to searching within body (`bodyBottomY < y < bodyTopY`).

**Benefits**:
- Prevents selecting headers from subsequent tables as summary rows
- Ensures summary rows belong to their correct parent table
- More accurate table extraction with vertically stacked layouts

#### Summary Row Deduplication

**Problem**: Summary rows were appearing twice in output—once as a body row and again after the footer separator. This occurred because the summary row was included in the body rows collection but also explicitly added after the footer.

**Solution**: Filter summary row from body rows before formatting (lines 1037-1039 in `src/parser.ts`):

```typescript
// Filter out the summary row from body rows to avoid duplication
const dataRows = summaryRow
    ? bodyRows.filter((r: Row) => r.y !== summaryRow.y)
    : bodyRows;
```

**Benefits**:
- Summary rows appear exactly once after the footer separator
- Clean, consistent table output format
- No duplicate data in extracted results

#### Time Off Column Alignment Fix

**Problem**: The Time Off table has a two-line header structure:
```
Available to Use | Plan Year Used
     to Use      |      Used
```

Column boundaries were calculated using the top-line header positions ("Available" at x=360.07, "Plan Year" at x=395.06), resulting in the boundary midpoint at x=377.565. This caused the "Floating" row value "8.00" at x=378.58 to fall into the wrong column ("Plan Year Used" instead of "Available to Use").

**Solution**: Changed to use bottom-line header X positions for column alignment (lines 190-205 in `src/parser.ts`):

```typescript
// Use bottom-line header positions for accurate column boundaries
// "to Use" at x=371.45, "Used" at x=414.58
// Boundary midpoint: (371.45 + 414.58) / 2 = 393.015
```

**Benefits**:
- "8.00" at x=378.58 now correctly falls left of boundary (393.015)
- Values align with their proper columns
- Handles multi-line headers accurately

#### Impact

These improvements collectively resolve:
- Missing summary rows for Earnings, Deductions, and Taxes tables
- Incorrect column alignment in Time Off table
- Table boundary detection errors causing content mixing
- Summary row duplication in output
- Summary rows selected from wrong tables

All fixes verified across 5 test files (20230701, 20250815, 20250801, 20250703, 20240112) with no regressions.


## Metadata section (no underline rules)

Some paystub metadata appears between the check header and the first table without header/footer rule lines. We extract and render this section using font‑style cues and positional grouping rather than underline detection.

What it covers
- Company name (bold)
- Employee name (bold)
- Section title: "Earnings Statement" (bold)
- A grid of label–value pairs across multiple columns, e.g. "Voucher Number | 91786"

Detection and parsing algorithm
1) Anchor the content region using the "Non Negotiable - This is not a check" marker.
  - Find the marker text (case‑insensitive) and set a boundary at markerY − 5.
  - Ignore all items above this boundary.
2) Constrain to the metadata band above the first table header (typically ~450 < y < ~513).
3) Identify bold items (fontName includes the header font, e.g., g_*_f3) to capture:
  - Company line (e.g., "GoFundMe Inc.")
  - Employee name (left side bold on the same band)
  - The literal title "Earnings Statement" (right side)
4) Group remaining items by Y (row) with a small tolerance (≈3 units) and sort each row by X.
5) Build label–value pairs left‑to‑right within each row using font weight:
  - Label: regular font (e.g., f1)
  - Value: immediately following bold font (e.g., f3)
  - Produce one pair per adjacent (label, value) duo; multiple pairs may exist per row (multiple columns).

Output format
- Emit the company and employee name as two lines, then the title, then an underline made of '=' matching the title width.
- Render each label–value as: "<Label> | <Value>" on its own line.
- Close the block with a '-' underline matching the title width, then a blank line before tables.

Example (actual output; ordering of pairs may vary by file layout, but each label stays with its value)
```
GoFundMe Inc.
Martin Orona
Earnings Statement
==================
Employee ID | 2606316
Fed Taxable Income | 8,041.64
Check Date | August 15, 2025
Voucher Number | 91786
Location | 101-NS_39-NS_6
Fed Filing Status | S+ $120
Period Beginning | July 27, 2025
Net Pay | 4,980.96
Salary | $8,081.54
State Filing Status | S-0
Period Ending | August 9, 2025
Total Hours Worked | 80.00
------------------
```

Implementation notes
- Implemented in `extractMetadataSection(items)` and invoked at the start of page rendering in `extractTextWithoutHorizontalLines()` so it precedes table output.
- Font family names come from PDF text items; the bold header font for this document family is `g_*_f3` and regular row font is `g_*_f1`.
- The algorithm is resilient to minor Y jitter and multi‑column layouts because pairs are derived from adjacent label/value items in X order on the same row.


