import { program } from 'commander';
import { readdir, stat, writeFile, readFile } from 'fs/promises';
import { join, basename, isAbsolute, dirname } from 'path';
import { parsePaystub, type PaystubData, loadPdfContent } from './parser';
import { loadRules, extractPayData } from './extractor';
import { formatPayDataAsCSV } from './output/csv';
import { writePayDataAsExcel } from './output/excel';
import * as XLSX from 'xlsx';

interface CliArgs {
    directory?: string;
    file?: string[];
    filePattern?: string;
    filePatternFlags?: string;
    inputRawPdfFile?: string; // --input:raw_pdf <path>
    payDataRegexParsingRules?: string;
    parsingTableContentBoundaryTolerance?: number; // --parsing:table_content_boundary_tolerance <pixels>
    output?: string;
    outputFile?: string; // --output:file <path|name>
    outputRawText?: boolean; // --output:raw_text
    outputUnprocessedTableText?: boolean; // --output:unprocessed_table_text
    outputUnprocessedTableTextPadded?: boolean; // --output:unprocessed_table_text_padded
    outputUnformatted?: boolean; // --output:unformatted
    outputConsole?: boolean; // --output:console
    outputCsv?: boolean; // --output:csv
    outputJson?: boolean; // --output:json
    outputExcel?: boolean; // --output:excel
    outputRawPdf?: boolean; // --output:raw_pdf
    outputRawPdfIncludeBinary?: boolean; // --output:raw_pdf_include_binary
    verbose: boolean;
    continue: boolean;
    pdfContentIncludeHorizontalLines?: boolean;
    pdfContentRawText?: boolean;
    testFixturesScrubPii?: boolean; // --test:fixtures:scrub_pii
    testFixturesScrubPiiSource?: string; // --test:fixtures:scrub_pii_source <path>
    testFixturesScrubPiiPaystub?: string; // --test:fixtures:scrub_pii_paystub <name>
    testFixturesScrubPiiTarget?: string[]; // --test:fixtures:scrub_pii_target <files...>
    testFixturesSimplifyJson?: string[]; // --test:fixtures:simplify_json <files...>
    testFixturesGenerate?: boolean; // --test:fixtures:generate
}

interface PiiScrubbingMapping {
    sourceValue: string;
    scrubbedValue: string;
    fieldLabel?: string; // Optional field label for context-aware replacement (row label like "CA", "REGULAR")
    excelColumnHeader?: string; // Column header for distinguishing Amount vs YTD in tables
    excelTableContext?: string; // Which table in Excel this mapping came from (Earnings, TimeOff, Taxes, Deductions)
    excelA1?: string; // Source cell reference in A1 style (e.g., C142)
    excelR1C1?: string; // Source cell reference in R1C1 style (e.g., R142C3)
    appliedCount?: number; // Times this mapping was applied
    alreadyScrubbed?: boolean; // True if scrubbed value already present in target (source not found)
}

interface PiiScrubbingData {
    paystubFile: string;
    mappings: PiiScrubbingMapping[];
}

/**
 * Resolves a file path that may contain glob-like patterns (*, ?) to actual file paths.
 * Converts glob wildcards to regex and matches against directory contents.
 * 
 * @param filePath - The file path or glob pattern (e.g., "20250703*.PDF")
 * @param baseDir - Optional base directory for relative paths
 * @returns Array of resolved file paths
 */
async function resolveFileGlob(filePath: string, baseDir?: string): Promise<string[]> {
    // Check if the path contains glob characters
    const hasGlob = /[*?]/.test(filePath);

    if (!hasGlob) {
        // No glob, return the path as-is (caller will validate existence)
        let resolvedPath = filePath;
        if (!isAbsolute(filePath) && baseDir) {
            resolvedPath = join(baseDir, filePath);
        }
        return [resolvedPath];
    }

    // Split into directory and filename pattern
    const dir = dirname(filePath);
    const pattern = basename(filePath);

    // Resolve the directory
    let searchDir = dir;
    if (!isAbsolute(dir) && baseDir) {
        searchDir = join(baseDir, dir);
    } else if (dir === '.' && baseDir) {
        searchDir = baseDir;
    }

    // Convert glob pattern to regex
    // Escape regex special chars except * and ?, then convert * to .* and ? to .
    const regexPattern = pattern
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')  // Escape regex special chars
        .replace(/\*/g, '.*')                    // * matches any characters
        .replace(/\?/g, '.');                    // ? matches single character
    const regex = new RegExp(`^${regexPattern}$`, 'i');

    // Read directory and filter by pattern
    const files = await readdir(searchDir);
    const matches = files
        .filter(f => regex.test(f))
        .map(f => join(searchDir, f));

    if (matches.length === 0) {
        throw new Error(`No files match pattern: ${filePath} (searched in ${searchDir})`);
    }

    return matches;
}

/**
 * Determines if a value is a field label/header rather than actual data
 * 
 * Field labels are non-numeric text values that describe what a data field contains.
 * This function filters out values that are clearly data (numbers, dates, account numbers)
 * to prevent them from being incorrectly treated as field labels.
 * 
 * Excluded patterns (returns false - these are DATA, not labels):
 * - Pure numbers: "123", "123.45", "1,234.56", "9,560.00"
 * - Currency: "$123.45", "-$45.00"
 * - Percentages: "12.5%", "100%"
 * - Dates: "01/15/2025", "12/31/2024"
 * - Masked account numbers: "***6457", "*** 6457"
 * 
 * Included patterns (returns true - these are LABELS):
 * - Text with letters: "Net Pay", "Total Direct Deposits", "Federal Tax"
 * - Mixed alphanumeric: "401(k)", "W-2"
 * 
 * @param value - The trimmed string value to check
 * @returns true if value is a field label, false if it's data
 */
function isFieldLabel(value: string): boolean {
    if (!value) return false;

    // Exclude numeric formats (currency, percentages, formatted numbers)
    if (value.match(/^[\d,.$%-]+$/)) return false;

    // Exclude dates in numeric format (MM/DD/YYYY or similar)
    if (value.match(/^\d+\/\d+\/\d+$/)) return false;

    // Exclude dates in text format (e.g., "March 21, 2025", "August 15, 2025")
    // Pattern: Month name (full or abbreviated) + day + year
    if (value.match(/^(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2},?\s+\d{4}$/i)) return false;

    // Exclude masked account numbers (asterisks followed by digits)
    if (value.match(/^\*+\s*\d+$/)) return false;

    // Everything else that contains some text is likely a field label
    return true;
}

interface TableBoundary {
    name: string;           // Table name (DirectDeposits, Earnings, etc)
    minY: number;          // Top Y coordinate of table
    maxY: number;          // Bottom Y coordinate of table
    columns: ColumnRange[]; // Column X ranges within this table
}

interface ColumnRange {
    minX: number;
    maxX: number;
}

/**
 * Finds the column header above an item by looking for known column header texts with similar X coordinate and higher Y
 * 
 * This handles layouts where headers are side-by-side horizontally above their values:
 * ```
 * Check Date          Voucher Number
 * March 21, 2025      91786
 * ```
 * 
 * For "91786" at (x=563, y=719), this finds "Voucher Number" at (x=518, y=731)
 * because they have similar X coordinates and Voucher Number has a higher Y (above in PDF coordinates).
 * 
 * IMPORTANT: Only returns recognized column headers (Amount, YTD, Rate, Hours, etc.)
 * to prevent arbitrary text from being misidentified as a column header.
 * 
 * @param items - Array of items with str, x, y properties
 * @param targetIndex - Index of the item we're finding the column header for
 * @returns The column header text, or undefined if not found
 */
function getColumnHeaderFromCoordinates(items: any[], targetIndex: number): string | undefined {
    const targetItem = items[targetIndex];
    if (!targetItem || typeof targetItem.y !== 'number' || typeof targetItem.x !== 'number') {
        return undefined;
    }

    const targetX = targetItem.x;
    const targetY = targetItem.y;

    // Look for items ABOVE (higher Y in PDF coordinates) with similar X coordinate
    // that are KNOWN column headers
    const X_TOLERANCE = 50; // Items within 50 pixels horizontally are considered same column
    const Y_SEARCH_RANGE = 100; // Look up to 100 pixels above for headers (increased for totals rows)

    // List of recognized column headers in paystub tables
    // These are the only texts that should be considered as column headers
    const KNOWN_COLUMN_HEADERS = [
        'Amount', 'YTD', 'Rate', 'Hours', 'Type', 'Account',
        'Available', 'to Use', 'Plan Year', 'Used', 'Available to Use', 'Plan Year Used'
    ];

    // Mapping to normalize partial headers to their full form
    // (PDF sometimes splits multi-line headers into separate text items)
    const HEADER_NORMALIZATION: Record<string, string> = {
        'to Use': 'Available to Use',
        'Available': 'Available to Use',
        'Plan Year': 'Plan Year Used',
        'Used': 'Plan Year Used'
    };

    let bestMatch: { item: any; yDistance: number; xDistance: number } | undefined;

    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item && typeof item.str === 'string' && typeof item.x === 'number' && typeof item.y === 'number') {
            const str = item.str.trim();

            // Check if this item is above the target and in the same column
            const xDiff = Math.abs(item.x - targetX);
            const yDiff = item.y - targetY; // Positive if item is above target

            // Only match KNOWN column headers, not arbitrary field labels
            const isKnownHeader = KNOWN_COLUMN_HEADERS.some(h =>
                str === h || str.toLowerCase() === h.toLowerCase()
            );

            if (xDiff <= X_TOLERANCE && yDiff > 0 && yDiff <= Y_SEARCH_RANGE && isKnownHeader) {
                // Found a potential column header
                // Prefer the closest header by Y distance, then by X distance as tiebreaker
                if (!bestMatch || yDiff < bestMatch.yDistance ||
                    (yDiff === bestMatch.yDistance && xDiff < bestMatch.xDistance)) {
                    bestMatch = { item, yDistance: yDiff, xDistance: xDiff };
                }
            }
        }
    }

    if (bestMatch) {
        const headerText = bestMatch.item.str.trim();
        // Normalize partial headers to their full form
        return HEADER_NORMALIZATION[headerText] || headerText;
    }
    return undefined;
}

/**
 * Finds a field label above an item by looking for text with similar X coordinate and higher Y
 * 
 * This handles vertical label-value layouts in metadata sections:
 * ```
 * Check Date          Voucher Number
 * July 3, 2025        89554
 * ```
 * 
 * Unlike getColumnHeaderFromCoordinates which only finds known table column headers,
 * this function finds arbitrary field labels that describe the value below them.
 * 
 * @param items - Array of items with str, x, y properties
 * @param targetIndex - Index of the item we're finding the field label for
 * @returns The field label text, or undefined if not found
 */
function getFieldLabelAbove(items: any[], targetIndex: number): string | undefined {
    const targetItem = items[targetIndex];
    if (!targetItem || typeof targetItem.y !== 'number' || typeof targetItem.x !== 'number') {
        return undefined;
    }

    const targetX = targetItem.x;
    const targetY = targetItem.y;

    // Look for items ABOVE (higher Y in PDF coordinates) with similar X coordinate
    const X_TOLERANCE = 60; // Items within 60 pixels horizontally are considered same column
    const Y_SEARCH_RANGE = 20; // Look up to 20 pixels above for labels (tight coupling)

    let bestMatch: { item: any; yDistance: number; xDistance: number } | undefined;

    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item && typeof item.str === 'string' && typeof item.x === 'number' && typeof item.y === 'number') {
            const str = item.str.trim();

            // Skip empty strings and numeric-only values
            if (!str || !isFieldLabel(str)) {
                continue;
            }

            // Check if this item is above the target and in the same column
            const xDiff = Math.abs(item.x - targetX);
            const yDiff = item.y - targetY; // Positive if item is above target

            if (xDiff <= X_TOLERANCE && yDiff > 0 && yDiff <= Y_SEARCH_RANGE) {
                // Found a potential field label
                // Prefer the closest label by Y distance, then by X distance as tiebreaker
                if (!bestMatch || yDiff < bestMatch.yDistance ||
                    (yDiff === bestMatch.yDistance && xDiff < bestMatch.xDistance)) {
                    bestMatch = { item, yDistance: yDiff, xDistance: xDiff };
                }
            }
        }
    }

    if (bestMatch) {
        return bestMatch.item.str.trim();
    }
    return undefined;
}

/**
 * Determines the row label for an item based on table and column coordinates
 * 
 * In paystub tables, rows can have multiple text values across columns.
 * The row label should be the text from the LEFTMOST column of that specific table.
 * 
 * Challenges:
 * - Multiple side-by-side tables (e.g., Direct Deposits on right, other data on left)
 * - Need to identify which table the item belongs to based on Y coordinate
 * - Need to find leftmost column of THAT table, not globally leftmost
 * 
 * Process:
 * 1. Build table boundaries from header items (Y ranges for each table)
 * 2. Build column ranges within each table (X ranges grouped by proximity)
 * 3. For target item: find its table by Y coordinate
 * 4. Find all items in same row (similar Y) in that table
 * 5. Return text from leftmost column of that table
 * 
 * @param items - Array of items with str, x, y properties
 * @param targetIndex - Index of the item we're finding the row label for
 * @returns The row label (leftmost text in the row), or undefined if not found
 */
function getRowLabelFromCoordinates(items: any[], targetIndex: number): string | undefined {
    const targetItem = items[targetIndex];
    if (!targetItem || typeof targetItem.y !== 'number') {
        return undefined;
    }

    const targetY = targetItem.y;
    const targetX = typeof targetItem.x === 'number' ? targetItem.x : undefined;

    // Step 1: Build table boundaries by detecting table headers
    const tables: TableBoundary[] = [];
    let currentTable: TableBoundary | null = null;

    for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item && typeof item.str === 'string' && typeof item.y === 'number') {
            const str = item.str.trim();

            // Detect section headers that terminate the current table
            if (str === 'Earnings Statement' || str === 'Check Date' || str === 'Pay Period') {
                // End current table - these are non-table sections
                currentTable = null;
            }
            // Detect table headers
            else if (str === 'Direct Deposits' || str === 'Bank Name' || str === 'Direct Deposit Voucher') {
                currentTable = { name: 'DirectDeposits', minY: item.y, maxY: item.y, columns: [] };
                tables.push(currentTable);
            } else if (str === 'Earnings' || str === 'Rate' || str === 'Hours') {
                currentTable = { name: 'Earnings', minY: item.y, maxY: item.y, columns: [] };
                tables.push(currentTable);
            } else if (str === 'Deductions') {
                currentTable = { name: 'Deductions', minY: item.y, maxY: item.y, columns: [] };
                tables.push(currentTable);
            } else if (str === 'Taxes') {
                currentTable = { name: 'Taxes', minY: item.y, maxY: item.y, columns: [] };
                tables.push(currentTable);
            } else if (str === 'Time Off' || str.includes('Available') || str.includes('Plan Year')) {
                currentTable = { name: 'TimeOff', minY: item.y, maxY: item.y, columns: [] };
                tables.push(currentTable);
            }

            // Extend current table's Y range, but not across large gaps (>50 pixels)
            // Large gaps indicate different sections (e.g., footer text)
            if (currentTable) {
                const gapFromMin = currentTable.minY - item.y;
                const gapFromMax = item.y - currentTable.maxY;

                // Only extend if the gap is reasonable (<50 pixels)
                if (item.y < currentTable.minY && gapFromMin < 50) {
                    currentTable.minY = item.y;
                } else if (item.y > currentTable.maxY && gapFromMax < 50) {
                    currentTable.maxY = item.y;
                }
            }
        }
    }

    // Step 2: Find which table the target item belongs to
    // Use the most specific (smallest range) matching table to handle overlaps
    let targetTable: TableBoundary | undefined;
    let smallestRange = Infinity;

    for (const table of tables) {
        if (targetY >= table.minY && targetY <= table.maxY) {
            const range = table.maxY - table.minY;
            if (range < smallestRange) {
                smallestRange = range;
                targetTable = table;
            }
        }
    }

    // Step 3: Find all items in the same row (similar Y)
    // For tables: filter to items within table boundaries
    // For non-tables (Earnings Statement): use all items at this Y coordinate
    let rowItems: any[];

    if (targetTable) {
        // Step 3a: Build columns for this table by analyzing X coordinates
        const tableItems = items.filter(item =>
            item &&
            typeof item.y === 'number' &&
            item.y >= targetTable.minY &&
            item.y <= targetTable.maxY &&
            typeof item.str === 'string' &&
            item.str.trim() !== ''
        );

        const xCoordinates = new Set<number>();
        for (const item of tableItems) {
            if (typeof item.x === 'number') {
                xCoordinates.add(Math.round(item.x));
            }
        }

        const sortedXs = Array.from(xCoordinates).sort((a, b) => a - b);

        // Group nearby X coordinates into columns (within 20 pixels)
        const columns: ColumnRange[] = [];
        for (const x of sortedXs) {
            const lastCol = columns[columns.length - 1];
            if (lastCol && x - lastCol.maxX < 20) {
                // Extend existing column
                lastCol.maxX = x;
            } else {
                // New column
                columns.push({ minX: x, maxX: x });
            }
        }

        targetTable.columns = columns;

        // Step 4: Find all items in the same row (similar Y) within this table
        rowItems = tableItems.filter(item =>
            Math.abs(item.y - targetY) < 2 && // Same row (within 2 pixels)
            typeof item.x === 'number' &&
            isFieldLabel(item.str.trim())
        );
    } else {
        // No table detected - find all field labels in the same row across entire document
        // This handles Earnings Statement and other non-table sections
        rowItems = items.filter(item =>
            item &&
            typeof item.y === 'number' &&
            Math.abs(item.y - targetY) < 2 && // Same row (within 2 pixels)
            typeof item.x === 'number' &&
            typeof item.str === 'string' &&
            isFieldLabel(item.str.trim())
        );
    }

    if (rowItems.length === 0) {
        return undefined;
    }

    // Step 5: Determine row label based on table structure
    // 
    // Two scenarios:
    // A. Standard table structure - Use FIRST COLUMN ONLY as row label
    //    Direct Deposits table row:
    //      Column 1 (x~322): "BANK OF AMERICA, N.A." (row label)
    //      Column 2 (x~379): "C" (account type - NOT a row label)
    //      Column 3 (x~464): "***6457" (account number)
    //      Column 4 (x~554): "4,980.96" (amount)
    //    → All values in this row get label "BANK OF AMERICA, N.A." from first column
    //
    // B. Horizontal label-value pairs (no table columns identified)
    //    Earnings Statement row:
    //      "Employee ID" "500" "Voucher Number" "91786"
    //    → Each value gets its nearest left label

    if (!targetX) {
        // No X coordinate for target - fall back to leftmost label
        rowItems.sort((a, b) => {
            const xDiff = a.x - b.x;
            if (xDiff !== 0) return xDiff;
            return Math.abs(a.y - targetY) - Math.abs(b.y - targetY);
        });
        return rowItems[0].str.trim();
    }

    // Check if we have identified table columns (multi-column table structure)
    if (targetTable && targetTable.columns && targetTable.columns.length > 1) {
        // Determine the table's horizontal X range
        const tableMinX = targetTable.columns[0].minX;
        const tableMaxX = targetTable.columns[targetTable.columns.length - 1].maxX;

        // Process:
        // 1. Determine which sub-table the target belongs to by finding nearby labels
        // 2. Use the leftmost label within that sub-table's horizontal range
        //
        // Handle side-by-side sub-tables: When multiple label columns exist in the same row
        // (e.g., "ER Cost of" at x=30 and "Vol Employee Life" at x=316),
        // determine which sub-table the target belongs to based on proximity

        if (targetX) {
            // Find the nearest label to the left of the target
            const labelsToLeft = rowItems.filter(item => item.x < targetX);

            if (labelsToLeft.length > 0) {
                // Sort by distance (closest first)
                labelsToLeft.sort((a, b) => (targetX - a.x) - (targetX - b.x));
                const nearestLabel = labelsToLeft[0];

                // Now find all labels in the same sub-table as the nearest label
                // by looking for labels with similar X coordinates (within 100 pixels)
                const subTableLabels = rowItems.filter(item =>
                    Math.abs(item.x - nearestLabel.x) < 100
                );

                if (subTableLabels.length > 0) {
                    // Sort by X (leftmost first), then by Y distance (closest to target row)
                    // The Y-distance tiebreaker handles overlapping text where one label obscures another
                    subTableLabels.sort((a, b) => {
                        const xDiff = a.x - b.x;
                        if (Math.abs(xDiff) > 1) return xDiff; // Different X columns
                        return Math.abs(a.y - targetY) - Math.abs(b.y - targetY); // Same X, prefer closest Y
                    });
                    return subTableLabels[0].str.trim();
                }

                return nearestLabel.str.trim();
            }
        }

        // Fallback: no targetX or no labels to left - use globally leftmost within table
        if (rowItems.length > 0) {
            rowItems.sort((a, b) => a.x - b.x);
            return rowItems[0].str.trim();
        }
    }

    // Scenario B: Horizontal label-value pairs (no clear column structure)
    // Use nearest label to the left

    // First, check if the target item itself is a field label
    // If so, don't look for labels to the left - this IS the label
    if (targetItem && typeof targetItem.str === 'string' && isFieldLabel(targetItem.str.trim())) {
        return undefined;
    }

    const labelsToLeft = rowItems.filter(item => item.x < targetX);

    if (labelsToLeft.length === 0) {
        // No labels to the left
        return undefined;
    }

    // Sort by distance from target (closest first), then by X (rightmost if equal distance)
    labelsToLeft.sort((a, b) => {
        const distA = targetX - a.x;
        const distB = targetX - b.x;
        if (Math.abs(distA - distB) > 1) return distA - distB; // Prefer closer label
        return b.x - a.x; // If equally distant, prefer rightmost (closer to target)
    });

    return labelsToLeft[0].str.trim();
}/**
 * Parse Excel file containing PII scrubbing data
 * @param filePath Path to the Excel file
 * @param paystubName Name of the paystub to extract mappings for
 * @returns PII scrubbing data for the specified paystub
 */
/**
 * Parse PII scrubbing mappings from an Excel file for a specific paystub
 * 
 * Excel Structure:
 * - The Excel file contains PII scrubbing data for multiple paystubs
 * - Each paystub section starts with a "Paystub File" header row
 * - Below that is the paystub filename, then metadata sections
 * - The data section has two headers: "Source Data" (column A) and "PII Scrubbed Data" (column N)
 * - Source data occupies columns A-M (13 columns)
 * - Scrubbed data mirrors the source layout in columns N-Z (13 columns offset)
 * 
 * Table Types:
 * 1. Earnings Statement: Label-value pairs where label is immediately left of value
 *    Example: Column J="Net Pay", Column K="4,980.96"
 * 2. Other tables (Direct Deposits, Earnings, Taxes, etc.): Label in first column, values in subsequent columns
 *    Example: Column G="BANK OF AMERICA", Column K="4,980.96"
 * 
 * Cell Value Extraction:
 * - Uses cell.w (formatted/displayed text) when available, falls back to cell.v (raw value)
 * - This ensures "9560" displays as "9,560.00" and dates show formatted
 * 
 * Mapping Creation:
 * - Compares each source cell with its corresponding scrubbed cell (13 columns to the right)
 * - Only creates mappings when values differ
 * - Detects field labels by looking 1-3 columns to the left for text values
 * - Multiple mappings can exist for the same source/scrubbed pair with different field labels
 *   (e.g., "4,980.96"=>"9,560.00" with labels "Net Pay", "C", "Total Direct Deposits")
 * 
 * @param filePath - Path to the Excel file containing PII scrubbing data
 * @param paystubName - Name of the paystub to extract mappings for
 * @returns Promise containing array of PII scrubbing mappings with field labels
 */
async function parsePiiScrubbingExcel(filePath: string, paystubName: string): Promise<PiiScrubbingData> {
    // Read the Excel file with cell styles to access formatted text (cell.w)
    const fileBuffer = await readFile(filePath);
    const workbook = XLSX.read(fileBuffer, { type: 'buffer', cellStyles: true });

    // Get the first worksheet
    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];

    // Verify the title
    const titleCell = worksheet['A1'];
    if (!titleCell || titleCell.v !== 'Data PII Scrubbing') {
        throw new Error(`Invalid Excel file format: Expected title "Data PII Scrubbing" in cell A1, got "${titleCell?.v}"`);
    }

    // Find the paystub section
    const range = XLSX.utils.decode_range(worksheet['!ref'] || 'A1');
    let paystubStartRow = -1;
    let dataStartRow = -1;

    // Scan through rows to find the paystub section
    for (let row = range.s.r; row <= range.e.r; row++) {
        const cellA = worksheet[XLSX.utils.encode_cell({ r: row, c: 0 })];

        // Check if this is a "Paystub File" header
        if (cellA && cellA.v === 'Paystub File') {
            // Check the next row for the paystub name
            const nextRowCell = worksheet[XLSX.utils.encode_cell({ r: row + 1, c: 0 })];
            if (nextRowCell && nextRowCell.v === paystubName) {
                paystubStartRow = row;
                break;
            }
        }
    }

    if (paystubStartRow === -1) {
        throw new Error(`Paystub "${paystubName}" not found in Excel file`);
    }

    // Find the "Source Data" and "PII Scrubbed Data" header row
    for (let row = paystubStartRow + 2; row <= range.e.r; row++) {
        const cellA = worksheet[XLSX.utils.encode_cell({ r: row, c: 0 })];
        const cellN = worksheet[XLSX.utils.encode_cell({ r: row, c: 13 })]// Column N (14th column, 0-indexed = 13)

        if (cellA && cellA.v === 'Source Data' && cellN && cellN.v === 'PII Scrubbed Data') {
            dataStartRow = row + 1; // Data starts on the next row
            break;
        }
    }

    if (dataStartRow === -1) {
        throw new Error(`Could not find "Source Data" and "PII Scrubbed Data" headers for paystub "${paystubName}"`);
    }

    // Extract mappings by comparing source and scrubbed columns
    const mappings: PiiScrubbingMapping[] = [];
    const seenMappings = new Set<string>(); // Track unique mappings to avoid duplicates
    let currentExcelTableContext: string | undefined; // Track which table section we're in (Earnings, TimeOff, etc.)

    // Persistent column-to-table mapping that carries across rows
    // Updated when we encounter table headers, inherited by subsequent data rows
    const persistentColumnTableMap: Map<number, string> = new Map();

    // Persistent column-to-header mapping (e.g., col 3 -> "Amount", col 4 -> "YTD")
    // This allows distinguishing between Amount and YTD columns in tables like Taxes, Earnings
    const persistentColumnHeaderMap: Map<number, string> = new Map();

    // Helper: convert 0-based col index to Excel letters
    const toA1 = (rowIndex: number, colIndex: number): string => {
        let n = colIndex + 1;
        let s = '';
        while (n > 0) {
            const rem = (n - 1) % 26;
            s = String.fromCharCode(65 + rem) + s;
            n = Math.floor((n - 1) / 26);
        }
        return s + (rowIndex + 1);
    };
    // Helper function to add a mapping
    const addMapping = (rowIndex: number, colIndex: number, source: string, scrubbed: string, fieldLabel?: string, excelColumnHeader?: string, excelTableContext?: string) => {
        // Include field label AND column header in the key to allow same value with different contexts
        // This is critical because the same value (e.g., "245.25") can appear in multiple places:
        // - As "CA" Amount in the Taxes table
        // - As "CA" YTD in the Taxes table (same row, different column)
        // By including the field label, column header, and table context, we create separate mappings
        // for each unique position, enabling context-aware replacement during scrubbing
        const mappingKey = `${source}::${scrubbed}::${fieldLabel || ''}::${excelColumnHeader || ''}::${excelTableContext || ''}`;
        if (!seenMappings.has(mappingKey)) {
            seenMappings.add(mappingKey);
            mappings.push({
                sourceValue: source,
                scrubbedValue: scrubbed,
                fieldLabel,
                excelColumnHeader,
                excelTableContext,
                excelA1: toA1(rowIndex, colIndex),
                excelR1C1: `R${rowIndex + 1}C${colIndex + 1}`,
                appliedCount: 0
            });
        }
    };

    // Scan through data rows until we hit the next "Paystub File" section or end of sheet
    for (let row = dataStartRow; row <= range.e.r; row++) {
        const cellA = worksheet[XLSX.utils.encode_cell({ r: row, c: 0 })];

        // Stop if we hit another "Paystub File" header
        if (cellA && cellA.v === 'Paystub File') {
            break;
        }

        // Detect table contexts for different column ranges in this row
        // Tables can appear side-by-side (e.g., Earnings in cols A-E, Deductions in cols F-K)
        // Check if this row contains table headers and update the persistent map
        let foundHeaderInRow = false;

        // Excel layout reference (rows are 1-indexed in Excel, 0-indexed here):
        // - R112-R113 (rows 111-112): Check Date summary info (small tables at top)
        // - R115-R119 (rows 114-118): Direct Deposits SUMMARY (duplicate at top)
        // - R128-R131 (rows 127-130): Earnings Statement METADATA (label-value pairs, NOT a table)
        // - R133+ (rows 132+): Main tables (Earnings, Deductions, Taxes, Direct Deposits, Time Off)
        //
        // We should only set table context for the MAIN tables (row >= 132), not for:
        // - Summary tables at top (which would incorrectly persist to metadata rows)
        // - Metadata section (which uses label-value pairs, not table format)
        const isMainTableRegion = row >= 132; // Skip header/summary/metadata rows

        // Scan for table headers to determine which columns belong to which table
        // Also capture column headers (Amount, YTD, Rate, Hours, etc.) for same-value disambiguation
        for (let col = 0; col <= 12; col++) {
            const cell = worksheet[XLSX.utils.encode_cell({ r: row, c: col })];
            if (cell && cell.v && typeof cell.v === 'string') {
                const cellValue = String(cell.v).trim();

                // Capture column headers for data columns (Amount, YTD, Rate, Hours, etc.)
                // These help distinguish between same-value cells in different columns
                // Only set these in the main table region to avoid confusion with summary headers
                const columnHeaders = ['Amount', 'YTD', 'Rate', 'Hours', 'Type', 'Account', 'Available', 'Plan Year', 'Used'];
                if (isMainTableRegion && columnHeaders.some(h => cellValue === h || cellValue.startsWith(h))) {
                    persistentColumnHeaderMap.set(col, cellValue);
                    foundHeaderInRow = true;
                }

                // When we find a table header, assign that table to this and nearby columns
                // in the PERSISTENT map - ONLY in the main table region
                if (isMainTableRegion) {
                    if (cellValue === 'Earnings' || cellValue === 'Rate' || cellValue === 'Hours') {
                        // Earnings table typically spans columns A-E (0-4)
                        for (let i = 0; i <= 4; i++) persistentColumnTableMap.set(i, 'Earnings');
                        currentExcelTableContext = 'Earnings';
                        foundHeaderInRow = true;
                    } else if (cellValue === 'Deductions' && col >= 5) {
                        // Deductions table on the right side (cols F-K, 5-10)
                        for (let i = 5; i <= 10; i++) persistentColumnTableMap.set(i, 'Deductions');
                        foundHeaderInRow = true;
                    } else if (cellValue === 'Deductions' && col <= 4) {
                        // Deductions table on the left side (cols A-E, 0-4)
                        for (let i = 0; i <= 4; i++) persistentColumnTableMap.set(i, 'Deductions');
                        currentExcelTableContext = 'Deductions';
                        foundHeaderInRow = true;
                    } else if (cellValue === 'Taxes' && col <= 4) {
                        // Taxes table on the left side (cols A-E, 0-4)
                        for (let i = 0; i <= 4; i++) persistentColumnTableMap.set(i, 'Taxes');
                        currentExcelTableContext = 'Taxes';
                        foundHeaderInRow = true;
                    } else if (cellValue === 'Direct Deposits' || cellValue === 'Type' || cellValue === 'Account') {
                        // Direct Deposits table typically on right side (cols F-K, 5-10)
                        for (let i = 5; i <= 10; i++) persistentColumnTableMap.set(i, 'DirectDeposits');
                        foundHeaderInRow = true;
                    } else if (cellValue === 'Time Off' || cellValue === 'Available to Use' || cellValue === 'Plan Year Used') {
                        // Time Off table typically on right side (cols F-K, 5-10)
                        for (let i = 5; i <= 10; i++) persistentColumnTableMap.set(i, 'TimeOff');
                        foundHeaderInRow = true;
                    }
                }
            }
        }

        // Data rows inherit the column mappings from the most recent header row
        // (The persistentColumnTableMap is not cleared, so it carries forward)

        // Try to find a field label in this row (scan left-to-right in source data section)
        // Field labels typically appear as text values before or adjacent to the data values
        let rowFieldLabel: string | undefined;

        // Look for common field label patterns in the leftmost columns
        for (let labelCol = 0; labelCol <= 12; labelCol++) {
            const labelCell = worksheet[XLSX.utils.encode_cell({ r: row, c: labelCol })];
            if (labelCell && labelCell.v && typeof labelCell.v === 'string') {
                const labelValue = String(labelCell.v).trim();
                // Check if this looks like a field label (contains letters and common label patterns)
                if (/[a-zA-Z]/.test(labelValue) &&
                    (labelValue.includes('Hours') || labelValue.includes('Date') ||
                        labelValue.includes('Pay') || labelValue.includes('Total') ||
                        labelValue.includes('Employee') || labelValue.includes('Location') ||
                        labelValue.includes('Salary') || labelValue.includes('Tax') ||
                        labelValue.includes('Deduction') || labelValue.includes('Earning') ||
                        labelValue.includes('Net') || labelValue.includes('Gross') ||
                        labelValue.includes('YTD') || labelValue.includes('Rate') ||
                        labelValue.includes('Amount') || labelValue.includes('Status') ||
                        labelValue.includes('Period') || labelValue.includes('Voucher') ||
                        labelValue.includes('Income') || labelValue.includes('ID'))) {
                    rowFieldLabel = labelValue;
                    break;
                }
            }
        }

        // Compare source columns (A-M, cols 0-12) with scrubbed columns (N-Z, cols 13+)
        // The scrubbed data mirrors the source data layout, offset by 13 columns
        for (let col = 0; col <= 12; col++) {
            const sourceCell = worksheet[XLSX.utils.encode_cell({ r: row, c: col })];
            const scrubbedCell = worksheet[XLSX.utils.encode_cell({ r: row, c: col + 13 })];

            // Only create mappings where both cells have values and they differ
            if (sourceCell && sourceCell.v && scrubbedCell && scrubbedCell.v) {
                // Use cell.w (formatted/displayed text) if available, otherwise fall back to cell.v (raw value)
                // This is CRITICAL: Excel stores 9560 internally but displays "9,560.00" with formatting
                // We need to match what appears in the PDF, which uses the formatted display value
                // cell.w contains the formatted text as the user sees it in Excel
                // cell.v contains the raw internal value
                const sourceValue = String(sourceCell.w || sourceCell.v).trim();
                const scrubbedValue = String(scrubbedCell.w || scrubbedCell.v).trim();

                // If values are different, this is a PII mapping
                if (sourceValue !== scrubbedValue) {
                    // Look for a field label for this specific value
                    // This handles two table formats:
                    // 1. Earnings Statement: label-value pairs (label immediately left of value)
                    //    Row 140: Col J="Net Pay", Col K="4,980.96" -> label="Net Pay"
                    // 2. Table rows: label in first column of that specific table, values in subsequent columns
                    //    Row 126: Col F="Total Direct Deposits", Col K="4,980.96" -> label="Total Direct Deposits"
                    //    NOT "C" which is just the account type column value
                    // Tables can be side-by-side, so we need to find the first column of THIS table
                    let cellFieldLabel = rowFieldLabel;

                    // Get the table context for this column
                    // IMPORTANT: Only use persistent column map - don't fall back to currentExcelTableContext
                    // for columns that weren't explicitly assigned to a table. This prevents metadata
                    // label-value pairs (like "Voucher Number | 89554") from incorrectly inheriting
                    // table context from a nearby table.
                    const cellTableContext = persistentColumnTableMap.get(col) || '';

                    // PRIORITY 1: Check first column of THIS table for row label
                    // Find the leftmost column that belongs to the same table as the current column
                    if (cellTableContext) {
                        let firstColOfTable = col;
                        for (let searchCol = col - 1; searchCol >= 0; searchCol--) {
                            if (persistentColumnTableMap.get(searchCol) === cellTableContext) {
                                firstColOfTable = searchCol;
                            } else {
                                break; // Hit a different table or empty space
                            }
                        }

                        // Search from the first column of the table towards the current column
                        // to find the first cell with a meaningful text label (row label)
                        // This handles tables where the row label isn't in the absolute first column:
                        //   Col F: empty   Col G: empty   Col H: "DENTAL INS"   Col I: Amount   Col J: YTD
                        for (let searchCol = firstColOfTable; searchCol < col; searchCol++) {
                            const searchCell = worksheet[XLSX.utils.encode_cell({ r: row, c: searchCol })];
                            if (searchCell && searchCell.v && typeof searchCell.v === 'string') {
                                const searchValue = String(searchCell.v).trim();
                                // If this cell contains meaningful text, use it as the field label
                                if (isFieldLabel(searchValue)) {
                                    cellFieldLabel = searchValue;
                                    break; // Use the first text label found
                                }
                            }
                        }
                    }

                    // PRIORITY 2: For cells NOT in a table, search leftward from the cell to find a label
                    // This handles layouts where label precedes value:
                    //   Col A: empty   Col B: "Salary"   Col C: "$8,081.54"
                    let foundLabelLeftward = false;
                    if (!cellTableContext && (!cellFieldLabel || cellFieldLabel === rowFieldLabel)) {
                        for (let searchCol = col - 1; searchCol >= 0; searchCol--) {
                            const searchCell = worksheet[XLSX.utils.encode_cell({ r: row, c: searchCol })];
                            if (searchCell && searchCell.v && typeof searchCell.v === 'string') {
                                const searchValue = String(searchCell.v).trim();
                                if (isFieldLabel(searchValue)) {
                                    cellFieldLabel = searchValue;
                                    foundLabelLeftward = true;
                                    break; // Use the first text label found (closest to the value)
                                }
                            }
                        }
                    }

                    // PRIORITY 3: If still no label, look for label immediately adjacent (1 column left)
                    // This is now a fallback for table cells where PRIORITY 1 didn't find a label
                    if (cellTableContext && (!cellFieldLabel || cellFieldLabel === rowFieldLabel)) {
                        const adjacentCol = col - 1;
                        if (adjacentCol >= 0) {
                            const adjacentCell = worksheet[XLSX.utils.encode_cell({ r: row, c: adjacentCol })];
                            if (adjacentCell && adjacentCell.v && typeof adjacentCell.v === 'string') {
                                const adjacentValue = String(adjacentCell.v).trim();
                                // If adjacent cell contains text (not just numbers), use it as the field label
                                if (isFieldLabel(adjacentValue)) {
                                    cellFieldLabel = adjacentValue;
                                }
                            }
                        }
                    }

                    // PRIORITY 4: Check the cell directly above for a label
                    // This handles vertical label-value layouts:
                    //   Row 191: "Voucher Number"
                    //   Row 192: "89554"
                    // Only use this if we didn't find a label by searching leftward
                    if (!foundLabelLeftward && (!cellFieldLabel || cellFieldLabel === rowFieldLabel)) {
                        const aboveRow = row - 1;
                        if (aboveRow >= 0) {
                            const aboveCell = worksheet[XLSX.utils.encode_cell({ r: aboveRow, c: col })];
                            if (aboveCell && aboveCell.v && typeof aboveCell.v === 'string') {
                                const aboveValue = String(aboveCell.v).trim();
                                // If cell above contains text (not just numbers), use it as the field label
                                if (isFieldLabel(aboveValue)) {
                                    cellFieldLabel = aboveValue;
                                }
                            }
                        }
                    }

                    // Get the column header for this column (e.g., "Amount", "YTD")
                    const cellColumnHeader = persistentColumnHeaderMap.get(col);

                    // Warn if there are multiple consecutive spaces (potential mismatch issue)
                    if (/\s{2,}/.test(sourceValue) || /\s{2,}/.test(scrubbedValue)) {
                        console.warn(`⚠️  Multiple spaces detected in Excel mapping at row ${row + 1}:`);
                        console.warn(`   Source: "${sourceValue}"`);
                        console.warn(`          visual: "${visualizeSpaces(sourceValue)}"`);
                        console.warn(`   Scrubbed: "${scrubbedValue}"`);
                        console.warn(`            visual: "${visualizeSpaces(scrubbedValue)}"`);
                        console.warn(`   (Spaces shown as '·'. Consecutive-space runs wrapped in [ ] )`);
                        console.warn(`   Please fix the spacing in the Excel file to ensure proper matching.`);
                    }

                    // Add ONLY the exact mapping; no numeric/date normalization variants
                    addMapping(row, col, sourceValue, scrubbedValue, cellFieldLabel, cellColumnHeader, cellTableContext);
                }
            }
        }
    }

    return {
        paystubFile: paystubName,
        mappings
    };
}

/**
 * Convert Excel date serial number to JavaScript Date
 */
function excelDateToJSDate(serial: number): Date | null {
    if (serial < 1 || serial > 100000) return null;
    // Excel dates start from January 1, 1900 (with a leap year bug)
    const excelEpoch = new Date(1899, 11, 30); // December 30, 1899
    const date = new Date(excelEpoch.getTime() + serial * 86400000);
    return date;
}

/**
 * Format date as "Month Day, Year"
 */
function formatDate(date: Date): string {
    const months = ['January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December'];
    return `${months[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()}`;
}

/**
 * Format number with commas
 */
function formatNumberWithCommas(num: number): string {
    const parts = num.toFixed(2).split('.');
    parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return parts.join('.');
}

/**
 * Visualize spaces inside a string to help locate consecutive spaces.
 * Replaces every space with '·'. Consecutive runs are wrapped in [ ].
 */
function visualizeSpaces(value: string): string {
    // First mark consecutive spaces
    return value
        .replace(/ {2,}/g, m => `[${m.replace(/ /g, '·')}]`)
        .replace(/ (?=[^\[]|$)/g, '·'); // remaining single spaces
}

/**
 * Handle JSON simplification mode for test fixtures
 */
async function handleJsonSimplification(options: CliArgs): Promise<void> {
    // Validate required options
    if (!options.testFixturesSimplifyJson || options.testFixturesSimplifyJson.length === 0) {
        throw new Error('--test:fixtures:simplify_json requires at least one file path');
    }

    if (options.verbose) {
        console.log('\n=== JSON Simplification Mode ===');
        console.log(`Files: ${options.testFixturesSimplifyJson.join(', ')}`);
    }

    const propertiesToRemove = ['x', 'y', 'fontName', 'width', 'height', 'fontSize', 'styleFamily', 'isBold'];

    for (const filePath of options.testFixturesSimplifyJson) {
        if (!filePath.endsWith('.json')) {
            console.warn(`Skipping non-JSON file: ${filePath}`);
            continue;
        }

        if (options.verbose) {
            console.log(`\n=== Processing: ${filePath} ===`);
        }

        // Read and parse the JSON file
        const content = await readFile(filePath, 'utf8');
        const jsonData = JSON.parse(content);

        // Simplify the JSON by removing specified properties
        const removedCount = simplifyJsonObject(jsonData, propertiesToRemove);

        // Create output filename with .simplified.json extension
        const outputPath = filePath.replace(/\.json$/, '.simplified.json');

        // Write simplified JSON
        await writeFile(outputPath, JSON.stringify(jsonData, null, 2), 'utf8');

        console.log(`✓ Simplified ${filePath} -> ${outputPath} (removed ${removedCount} properties)`);
    }

    console.log('\n=== JSON Simplification Complete ===');
}

/**
 * Recursively remove specified properties from JSON object
 * Also converts textItems arrays from [{str: "text"}] to just ["text"] for readability
 */
function simplifyJsonObject(obj: any, propertiesToRemove: string[]): number {
    let removedCount = 0;

    if (Array.isArray(obj)) {
        // Recursively process array elements
        for (const item of obj) {
            if (typeof item === 'object' && item !== null) {
                removedCount += simplifyJsonObject(item, propertiesToRemove);
            }
        }
    } else if (typeof obj === 'object' && obj !== null) {
        // Simplify textItems/items arrays: filter empty, then convert to plain strings
        for (const arrayKey of ['textItems', 'items']) {
            if (obj[arrayKey] && Array.isArray(obj[arrayKey])) {
                const originalLength = obj[arrayKey].length;
                // Filter out empty/whitespace-only items and convert to plain strings
                obj[arrayKey] = obj[arrayKey]
                    .filter((item: any) => {
                        if (item && typeof item === 'object' && typeof item.str === 'string') {
                            return item.str.trim().length > 0;
                        }
                        return true; // Keep non-object items
                    })
                    .map((item: any) => {
                        // Convert {str: "text"} to just "text"
                        if (item && typeof item === 'object' && typeof item.str === 'string') {
                            return item.str;
                        }
                        return item;
                    });
                const filtered = originalLength - obj[arrayKey].length;
                if (filtered > 0) {
                    removedCount += filtered;
                }
            }
        }

        // Remove specified properties from this object
        for (const prop of propertiesToRemove) {
            if (obj.hasOwnProperty(prop)) {
                delete obj[prop];
                removedCount++;
            }
        }

        // Recursively process nested objects/arrays
        for (const key in obj) {
            if (obj.hasOwnProperty(key)) {
                const value = obj[key];
                if (typeof value === 'object' && value !== null) {
                    removedCount += simplifyJsonObject(value, propertiesToRemove);
                }
            }
        }
    }

    return removedCount;
}

/**
 * Extract raw PDF data including pagesDetailed structure
 * Shared implementation to ensure consistent output across all code paths
 */
async function extractRawPdfData(buffer: Buffer, includeBinary: boolean = false): Promise<any> {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pdfMod: any = require('pdf-parse');

    // Configure pdf.js standard fonts
    let standardFontDataUrl = '';
    try {
        const pkgPath = require.resolve('pdfjs-dist/package.json');
        const dir = join(dirname(pkgPath), 'standard_fonts');
        standardFontDataUrl = dir.endsWith('/') ? dir : dir + '/';
    } catch { }

    try {
        const modern = require('pdfjs-dist/build/pdf.js');
        if (modern?.GlobalWorkerOptions) modern.GlobalWorkerOptions.standardFontDataUrl = standardFontDataUrl;
    } catch { }
    try {
        const legacy = require('pdfjs-dist/legacy/build/pdf.js');
        if (legacy?.GlobalWorkerOptions) legacy.GlobalWorkerOptions.standardFontDataUrl = standardFontDataUrl;
    } catch { }

    let fullObj: any;
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
        try {
            const msg = args && args.length > 0 ? String(args[0]) : '';
            if (/standardFontDataUrl|UnknownErrorException/i.test(msg)) {
                return;
            }
        } catch { }
        return (originalWarn as any)(...args);
    };

    try {
        if (typeof pdfMod === 'function') {
            fullObj = await pdfMod(buffer);
            delete fullObj.text;
            if (includeBinary) {
                fullObj.binaryBase64 = buffer.toString('base64');
            }
        } else if (typeof pdfMod.default === 'function') {
            fullObj = await pdfMod.default(buffer);
            delete fullObj.text;
            if (includeBinary) {
                fullObj.binaryBase64 = buffer.toString('base64');
            }
        } else {
            const Parser = pdfMod.PDFParse || pdfMod.default || pdfMod.parser || pdfMod.Parser;
            if (!Parser) throw new Error('pdf-parse parser class not found');
            const parser = new Parser(new Uint8Array(buffer), { standardFontDataUrl });
            const doc = await parser.load();
            let text = '';
            try { text = await parser.getText(); } catch { }
            let info: any = {};
            try { info = await parser.getInfo(); } catch { }
            const numpages = (doc as any).numPages ?? info?.numpages ?? undefined;
            const pagesDetailed: Array<any> = [];

            const detectHorizontalRulesWithRanges = (operatorList: any): Array<{ y: number; x1: number; x2: number }> => {
                const rules: Array<{ y: number; x1: number; x2: number }> = [];
                const ops = operatorList.fnArray;
                const args = operatorList.argsArray;
                let prevX: number | null = null;
                let prevY: number | null = null;
                for (let i = 0; i < ops.length; i++) {
                    const opArgs = args[i] || [];
                    if (opArgs.length === 4) {
                        const [x, y, w, h] = opArgs;
                        if ([x, y, w, h].every((v: any) => typeof v === 'number')) {
                            if (Math.abs(h) < 5 && Math.abs(w) > 50) {
                                const x1 = Math.min(x, x + w);
                                const x2 = Math.max(x, x + w);
                                rules.push({ y, x1, x2 });
                            }
                        }
                    }
                    if (opArgs.length === 2 && typeof opArgs[0] === 'number' && typeof opArgs[1] === 'number') {
                        const x2 = opArgs[0];
                        const y2 = opArgs[1];
                        if (prevX !== null && prevY !== null) {
                            if (Math.abs(y2 - prevY) < 1 && Math.abs(x2 - prevX) > 50) {
                                const x1 = Math.min(prevX, x2);
                                const xMax = Math.max(prevX, x2);
                                rules.push({ y: prevY, x1, x2: xMax });
                            }
                        }
                        prevX = x2;
                        prevY = y2;
                    }
                }
                rules.sort((a, b) => b.y - a.y || a.x1 - b.x1);
                const deduped: Array<{ y: number; x1: number; x2: number }> = [];
                for (const r of rules) {
                    const last = deduped[deduped.length - 1];
                    if (!last || Math.abs(last.y - r.y) > 2 || Math.abs(last.x1 - r.x1) > 2 || Math.abs(last.x2 - r.x2) > 2) {
                        deduped.push(r);
                    }
                }
                return deduped;
            };

            const numPagesInt = (doc as any).numPages || 0;
            for (let p = 1; p <= numPagesInt; p++) {
                const page = await doc.getPage(p);
                const [textContent, operatorList] = await Promise.all([
                    page.getTextContent(),
                    page.getOperatorList(),
                ]);
                const viewport = page.getViewport({ scale: 1 });
                const rules = detectHorizontalRulesWithRanges(operatorList);
                const pageStyles = (textContent as any).styles || {};
                const items = (textContent.items || []).map((it: any) => {
                    const tr = it.transform || [];
                    const style = pageStyles[it.fontName] || {};
                    const styleFamily = style.fontFamily as string | undefined;
                    const styleWeight = style.fontWeight as number | string | undefined;
                    const isBold = Boolean(
                        (styleFamily && /bold/i.test(styleFamily)) ||
                        (typeof styleWeight === 'number' && styleWeight >= 600) ||
                        (typeof styleWeight === 'string' && /(bold|[6-9]00)/i.test(styleWeight))
                    );
                    return {
                        str: it.str,
                        x: tr[4],
                        y: tr[5],
                        fontName: it.fontName,
                        width: it.width,
                        height: it.height,
                        fontSize: it.height,
                        styleFamily,
                        isBold,
                    };
                });
                pagesDetailed.push({
                    number: p,
                    width: viewport.width,
                    height: viewport.height,
                    textItems: items,
                    horizontalRules: rules,
                    styles: pageStyles
                });
            }
            fullObj = includeBinary
                ? { numpages, info, pagesDetailed, binaryBase64: buffer.toString('base64') }
                : { numpages, info, pagesDetailed };
        }
    } finally {
        console.warn = originalWarn;
    }

    return fullObj;
}

/**
 * Handle test fixture generation mode
 * Generates test fixtures from a source paystub PDF by:
 * 1. Extracting raw PDF JSON (for PII-free testing)
 * 2. Extracting table text
 * 3. Scrubbing PII from generated fixtures
 */
async function handleTestFixtureGeneration(options: CliArgs): Promise<void> {
    // Validate required options
    if (!options.file || options.file.length === 0) {
        throw new Error('--test:fixtures:generate requires --file to specify the source paystub PDF');
    }
    if (!options.testFixturesScrubPiiSource) {
        throw new Error('--test:fixtures:generate requires --test:fixtures:scrub_pii_source for PII scrubbing');
    }

    if (options.verbose) {
        console.log('\n=== Test Fixture Generation Mode ===');
        console.log(`Source PDF: ${options.file.join(', ')}`);
        console.log(`PII Source Excel: ${options.testFixturesScrubPiiSource}`);
    }

    // Resolve the source file path (supports glob patterns like "20250703*.PDF")
    const resolvedFiles = await resolveFileGlob(options.file[0], options.directory);
    if (resolvedFiles.length > 1) {
        throw new Error(`--test:fixtures:generate expects a single file, but pattern matched ${resolvedFiles.length} files: ${resolvedFiles.join(', ')}`);
    }
    const sourceFilePath = resolvedFiles[0];

    // Verify file exists
    const fileStats = await stat(sourceFilePath).catch(() => null);
    if (!fileStats || !fileStats.isFile()) {
        throw new Error(`Source file not found: ${sourceFilePath}`);
    }

    // Determine output directory (fixtures/ subdirectory)
    const fixturesDir = 'fixtures';

    // Step 1: Generate raw PDF JSON
    // IMPORTANT: Extract raw PDF data FIRST before any other PDF operations
    // to avoid pdf.js re-initialization that causes different font dictionary indices (d0 vs d1)
    console.log(`\nExtracting raw PDF data...`);
    const buffer = await readFile(sourceFilePath);
    const fullObj = await extractRawPdfData(buffer, false);

    // Import parser functions once for all operations
    const { processRawPdfPages } = await import('./parser.js');

    // Extract check date from the raw PDF data to determine filename
    let checkDate = '';
    try {
        // Process the pagesDetailed to extract text for parsing
        const text = processRawPdfPages(fullObj.pagesDetailed, false, options.parsingTableContentBoundaryTolerance, false);

        const rulesPath = options.payDataRegexParsingRules || 'src/regex.rules.json';
        const rules = await loadRules(rulesPath);
        const extractedData = extractPayData(text, rules, false);

        // Parse check date and format as yyyymmdd
        if (extractedData?.check?.check_date) {
            const date = new Date(extractedData.check.check_date);
            const year = date.getFullYear();
            const month = String(date.getMonth() + 1).padStart(2, '0');
            const day = String(date.getDate()).padStart(2, '0');
            checkDate = `${year}${month}${day}`;
        }
    } catch (error) {
        console.warn(`Warning: Could not extract check date: ${(error as Error).message}`);
        // Fallback to timestamp
        checkDate = new Date().toISOString().split('T')[0].replace(/-/g, '');
    }

    if (!checkDate) {
        throw new Error('Failed to determine check date for fixture file naming');
    }

    console.log(`Generating fixtures for check date: ${checkDate}`);

    const rawPdfFilename = `paystub_${checkDate}.json`;
    const rawPdfPath = join(fixturesDir, rawPdfFilename);

    console.log(`\n[1/3] Writing raw PDF JSON: ${rawPdfFilename}`);
    await writeFile(rawPdfPath, JSON.stringify(fullObj, null, 2), 'utf8');
    console.log(`✓ Generated: ${rawPdfFilename}`);

    // Step 2: Scrub PII from JSON fixture
    console.log(`\n[2/3] Scrubbing PII from JSON`);

    // Determine paystub name from the source filename
    const sourceBasename = basename(sourceFilePath);

    const piiScrubbingOptions: CliArgs = {
        ...options,
        testFixturesScrubPii: true,
        testFixturesScrubPiiPaystub: sourceBasename,
        testFixturesScrubPiiTarget: [rawPdfPath],
        verbose: options.verbose,
        continue: false
    };

    await handlePiiScrubbing(piiScrubbingOptions);

    // Step 3: Generate table text file from scrubbed JSON
    const tableTextFilename = `paystub_${checkDate}_tables.txt`;
    const tableTextPath = join(fixturesDir, tableTextFilename);

    console.log(`\n[3/3] Generating table text from scrubbed JSON: ${tableTextFilename}`);

    // Read the scrubbed JSON to generate table text
    const scrubbedJsonContent = await readFile(rawPdfPath, 'utf8');
    const scrubbedObj = JSON.parse(scrubbedJsonContent);

    // Use the scrubbed pagesDetailed data to generate table text
    const tableText = processRawPdfPages(
        scrubbedObj.pagesDetailed || scrubbedObj,
        false, // verbose: false (matching default behavior)
        options.parsingTableContentBoundaryTolerance,
        false  // padColumns: false (matching --output:unprocessed_table_text without padding)
    );

    await writeFile(tableTextPath, tableText, 'utf8');
    console.log(`✓ Generated: ${tableTextFilename}`);

    console.log('\n=== Test Fixture Generation Complete ===');
    console.log(`Generated files:`);
    console.log(`  - ${rawPdfFilename}`);
    console.log(`  - ${rawPdfFilename.replace('.json', '.simplified.json')} (auto-generated)`);
    console.log(`  - ${tableTextFilename}`);
}

/**
 * Handle PII scrubbing mode for test fixtures
 */
async function handlePiiScrubbing(options: CliArgs): Promise<void> {
    // Validate required options
    if (!options.testFixturesScrubPiiSource) {
        throw new Error('--test:fixtures:scrub_pii_source is required when using --test:fixtures:scrub_pii');
    }
    if (!options.testFixturesScrubPiiPaystub) {
        throw new Error('--test:fixtures:scrub_pii_paystub is required when using --test:fixtures:scrub_pii');
    }

    // If no target files provided, derive defaults from paystub filename
    let targetFiles = options.testFixturesScrubPiiTarget || [];
    if (targetFiles.length === 0) {
        // Extract date from paystub filename (e.g., "20250801 - Classy - Pay Statement - ..." -> "20250801")
        const dateMatch = options.testFixturesScrubPiiPaystub.match(/^(\d{8})/);
        if (!dateMatch) {
            throw new Error(`Could not extract date (YYYYMMDD) from paystub filename: "${options.testFixturesScrubPiiPaystub}". Expected format: "YYYYMMDD - ..."`);
        }
        const dateStr = dateMatch[1];
        targetFiles = [
            `fixtures/paystub_${dateStr}.json`,
            `fixtures/paystub_${dateStr}_tables.txt`
        ];
        console.log(`No --test:fixtures:scrub_pii_target provided; defaulting to:`);
        targetFiles.forEach(f => console.log(`  - ${f}`));
    }

    if (options.verbose) {
        console.log('\n=== PII Scrubbing Mode ===');
        console.log(`Source Excel: ${options.testFixturesScrubPiiSource}`);
        console.log(`Paystub: ${options.testFixturesScrubPiiPaystub}`);
        console.log(`Target files: ${targetFiles.join(', ')}`);
    }

    // Parse the Excel file to get PII scrubbing mappings
    const piiData = await parsePiiScrubbingExcel(
        options.testFixturesScrubPiiSource,
        options.testFixturesScrubPiiPaystub
    );

    if (options.verbose) {
        console.log(`\nFound ${piiData.mappings.length} PII mappings:`);
        piiData.mappings.forEach(m => {
            const fieldInfo = m.fieldLabel ? ` [${m.fieldLabel}]` : '';
            const colInfo = m.excelColumnHeader ? ` {${m.excelColumnHeader}}` : '';
            const tableInfo = m.excelTableContext ? ` (${m.excelTableContext} table)` : '';
            console.log(`  "${m.sourceValue}" => "${m.scrubbedValue}"${fieldInfo}${colInfo}${tableInfo}`);
        });
    }

    // Apply mappings to each target file
    for (const targetFile of targetFiles) {
        if (options.verbose) {
            console.log(`\n=== Processing target file: ${targetFile} ===`);
        }

        // Determine file type
        const isJson = targetFile.endsWith('.json');
        const isTxt = targetFile.endsWith('.txt');

        if (!isJson && !isTxt) {
            console.warn(`Skipping unsupported file type: ${targetFile}`);
            continue;
        }

        // Check if file exists; skip if not
        try {
            await stat(targetFile);
        } catch {
            console.log(`  Skipping (file does not exist): ${targetFile}`);
            console.log(`    Hint: Use --test:fixtures:generate to create fixture files from a source PDF`);
            continue;
        }

        // Read the file
        let content = await readFile(targetFile, 'utf8');
        const originalContent = content;
        let replacementCount = 0;

        // Sort mappings by source value length (longest first) to avoid partial replacements
        const sortedMappings = [...piiData.mappings].sort(
            (a, b) => b.sourceValue.length - a.sourceValue.length
        );

        if (isJson) {
            // For JSON files, parse and only replace text in "str" properties and "text" fields
            const jsonData = JSON.parse(content);
            replacementCount = scrubJsonObject(jsonData, sortedMappings, options.verbose);

            // Check for mappings where source not found but scrubbed value already present
            const jsonString = JSON.stringify(jsonData);
            for (const mapping of sortedMappings) {
                if (!mapping.appliedCount && jsonString.includes(mapping.scrubbedValue)) {
                    mapping.alreadyScrubbed = true;
                }
            }

            // Note: The text reconstruction is handled by scrubJsonObject which updates str properties in-place
            // The pagesDetailed.textItems[].str values are already scrubbed, no further action needed

            content = JSON.stringify(jsonData, null, 2);

            // Automatically create a simplified JSON variant to aid verification
            try {
                const simplifiedData = JSON.parse(JSON.stringify(jsonData));
                const propertiesToRemove = ['x', 'y', 'fontName', 'width', 'height', 'fontSize', 'styleFamily', 'isBold'];
                const removedCount = simplifyJsonObject(simplifiedData, propertiesToRemove);
                const simplifiedPath = targetFile.replace(/\.json$/, '.simplified.json');
                await writeFile(simplifiedPath, JSON.stringify(simplifiedData, null, 2), 'utf8');
                if (options.verbose) {
                    console.log(`  Created simplified JSON: ${simplifiedPath} (removed ${removedCount} properties)`);
                }
            } catch (e) {
                console.warn(`  Failed to create simplified JSON for ${targetFile}: ${(e as Error).message}`);
            }
        } else {
            // For text files, apply each mapping globally
            for (const mapping of sortedMappings) {
                const regex = new RegExp(escapeRegExp(mapping.sourceValue), 'g');
                const matches = content.match(regex);
                if (matches) {
                    content = content.replace(regex, mapping.scrubbedValue);
                    replacementCount += matches.length;
                    mapping.appliedCount = (mapping.appliedCount || 0) + matches.length;
                    if (options.verbose) {
                        console.log(`  Replaced ${matches.length}x: "${mapping.sourceValue}" => "${mapping.scrubbedValue}"`);
                    }
                }
            }
            // Check for mappings where source not found but scrubbed value already present
            for (const mapping of sortedMappings) {
                if (!mapping.appliedCount && content.includes(mapping.scrubbedValue)) {
                    mapping.alreadyScrubbed = true;
                }
            }
        }

        // Write the scrubbed content back to the file
        if (content !== originalContent) {
            await writeFile(targetFile, content, 'utf8');
            console.log(`✓ Scrubbed ${targetFile}: ${replacementCount} replacements made`);
        } else {
            console.log(`  No changes needed for ${targetFile}`);
        }
    }

    // After processing all targets, verify every mapping was applied at least once
    // Exclude mappings where the scrubbed value is already present (previously scrubbed or never had PII)
    const alreadyScrubbedCount = piiData.mappings.filter(m => !m.appliedCount && m.alreadyScrubbed).length;
    const unmatched = piiData.mappings.filter(m => !m.appliedCount && !m.alreadyScrubbed);

    if (alreadyScrubbedCount > 0) {
        console.log(`\n✓ ${alreadyScrubbedCount} mapping(s) skipped (target already contains scrubbed value).`);
    }

    if (unmatched.length > 0) {
        console.error(`\n✗ ${unmatched.length} mapping(s) were NOT applied (source value not found, scrubbed value also missing).`);
        for (const m of unmatched) {
            const labelInfo = m.fieldLabel ? ` [${m.fieldLabel}]` : '';
            const colInfo = m.excelColumnHeader ? ` {${m.excelColumnHeader}}` : '';
            const tableInfo = m.excelTableContext ? ` (${m.excelTableContext})` : '';
            console.error(`  - ${m.excelA1 || '?'} / ${m.excelR1C1 || '?'}: "${m.sourceValue}" => "${m.scrubbedValue}"${labelInfo}${colInfo}${tableInfo}`);
        }
        console.error('\nFailure: At least one Excel mapping source value was not found verbatim in the target file(s).');
        console.error('Action: Adjust the Excel Source Data cells so their formatted values match the extracted JSON/text exactly.');
        // Non-zero exit by default to signal mismatch
        process.exitCode = 1;
    } else {
        console.log('\n✓ All mappings applied or already scrubbed (no unmatched source values).');
    }

    console.log('\n=== PII Scrubbing Complete ===');
}

/**
 * Recursively scrub PII from JSON object, only replacing text in "str" and "text" properties
 * Uses field-label-aware replacement with table context and column header tracking
 * 
 * Context-Aware Replacement Strategy:
 * - Tracks the current field label by monitoring "str" values as we traverse the JSON
 * - Tracks the column header (Amount, YTD, etc.) using X coordinates
 * - When a value is encountered, it's only replaced if:
 *   1. A mapping exists for that source=>scrubbed value pair, AND
 *   2. The mapping's field label matches the current field label context, AND
 *   3. The mapping's column header matches (if specified)
 * 
 * Field Label Tracking:
 * - Updates currentFieldLabel when encountering non-numeric text values
 * - Excludes formatted numbers (e.g., "4,980.96"), currency ("$123.00"), percentages from being labels
 * - This prevents values from being mistaken as labels
 * 
 * Column Header Tracking:
 * - Uses getColumnHeaderFromCoordinates() to find headers like "Amount", "YTD" above each value
 * - Essential for distinguishing same-value cells in different columns (e.g., CA Amount vs CA YTD)
 * 
 * Example:
 * When processing: {str: "Net Pay"}, {str: "4,980.96"}
 * - First item sets currentFieldLabel = "Net Pay"
 * - Second item has value "4,980.96" which won't update the label (it's a formatted number)
 * - The mapping "4,980.96"=>"9,560.00" [Net Pay] will match and be applied
 * - But mapping "4,980.96"=>"9,560.00" [C] will be skipped (wrong label)
 * 
 * @param obj - The JSON object to scrub (can be object, array, or primitive)
 * @param mappings - Array of PII mappings with source, scrubbed, and optional field label
 * @param verbose - Whether to log debug information about replacement decisions
 * @param context - Current path context for debugging (array of keys)
 * @param prevFieldLabel - Field label from parent/previous sibling for context (row label like "CA")
 * @param tableContext - Current table name (e.g., "TimeOff", "Earnings") for multi-table fields
 * @param columnHeader - Column header (e.g., "Amount", "YTD") for same-row disambiguation
 * @returns Number of replacements made
 */
function scrubJsonObject(obj: any, mappings: PiiScrubbingMapping[], verbose: boolean, context: string[] = [], prevFieldLabel?: string, tableContext?: string, columnHeader?: string): number {
    let replacementCount = 0;

    if (typeof obj === 'string') {
        return 0;
    }

    if (Array.isArray(obj)) {
        let lastFieldLabel: string | undefined = prevFieldLabel;
        let currentTableContext = tableContext;

        for (let i = 0; i < obj.length; i++) {
            const item = obj[i];
            if (item && typeof item === 'object') {
                // Check if this item indicates a table header/section
                if (typeof item.str === 'string') {
                    const str = item.str.trim();

                    // Detect section terminators - clear table context
                    if (str === 'Earnings Statement' || str === 'Check Date' || str === 'Pay Period') {
                        currentTableContext = undefined;
                    }
                    // Detect table section headers
                    else if (str === 'Time Off' || str.includes('Available') || str.includes('Plan Year')) {
                        currentTableContext = 'TimeOff';
                    } else if (str === 'Earnings' || str === 'Rate' || str === 'Hours') {
                        currentTableContext = 'Earnings';
                    } else if (str === 'Deductions') {
                        currentTableContext = 'Deductions';
                    } else if (str === 'Taxes') {
                        currentTableContext = 'Taxes';
                    } else if (str === 'Direct Deposits' || str === 'Bank Name' || str === 'Direct Deposit Voucher') {
                        currentTableContext = 'DirectDeposits';
                    }
                    // Clear table context if item is outside all table boundaries
                    // This handles footer text and other non-table content
                    else if (currentTableContext && typeof item.y === 'number') {
                        // Check if this item's Y coordinate falls within the detected table boundary
                        // Use the same table boundary detection logic as getRowLabelFromCoordinates
                        const rowLabel = getRowLabelFromCoordinates(obj, i);
                        // If no row label found, this item is not in any table
                        if (!rowLabel) {
                            currentTableContext = undefined;
                            lastFieldLabel = undefined; // Clear field label too
                        }
                    }

                    // PRIORITY 1: Use row-based logic for horizontal table layouts
                    // This handles side-by-side tables correctly by finding the leftmost column
                    // of the SPECIFIC table this item belongs to
                    const rowLabel = getRowLabelFromCoordinates(obj, i);
                    if (rowLabel) {
                        lastFieldLabel = rowLabel;
                    }
                    // PRIORITY 2: Check for field label directly above this item
                    // This handles vertical label-value layouts in metadata sections:
                    //   Check Date          Voucher Number
                    //   July 3, 2025        89554
                    else {
                        const labelAbove = getFieldLabelAbove(obj, i);
                        if (labelAbove) {
                            lastFieldLabel = labelAbove;
                        }
                        // PRIORITY 3: Check for column header above this item (for table column headers)
                        // This is for known column headers like Amount, YTD, etc.
                        else {
                            const colHeader = getColumnHeaderFromCoordinates(obj, i);
                            if (colHeader) {
                                lastFieldLabel = colHeader;
                            }
                        }
                    }
                }

                // Get the column header for this item (Amount, YTD, etc.) for disambiguation
                const itemColumnHeader = getColumnHeaderFromCoordinates(obj, i);

                replacementCount += scrubJsonObject(item, mappings, verbose, context, lastFieldLabel, currentTableContext, itemColumnHeader);
            }
        }
    } else if (typeof obj === 'object' && obj !== null) {
        let currentFieldLabel = prevFieldLabel;
        let currentTableContext = tableContext;
        let currentColumnHeader = columnHeader;

        for (const key in obj) {
            if (obj.hasOwnProperty(key)) {
                const value = obj[key];
                if ((key === 'str' || key === 'text') && typeof value === 'string') {
                    const trimmedValue = value.trim();

                    // Check for table section headers
                    if (trimmedValue === 'Time Off' || trimmedValue.includes('Available') || trimmedValue.includes('Plan Year') || value.includes('\nTime Off\n')) {
                        currentTableContext = 'TimeOff';
                    } else if (trimmedValue === 'Earnings' || trimmedValue === 'Rate' || trimmedValue === 'Hours' || value.includes('\nEarnings ')) {
                        currentTableContext = 'Earnings';
                    } else if (trimmedValue === 'Deductions' || value.includes('\nDeductions ')) {
                        currentTableContext = 'Deductions';
                    } else if (trimmedValue === 'Taxes' || value.includes('\nTaxes ')) {
                        currentTableContext = 'Taxes';
                    } else if (trimmedValue === 'Direct Deposits' || trimmedValue === 'Bank Name' || trimmedValue === 'Direct Deposit Voucher' || value.includes('\nDirect Deposits\n')) {
                        currentTableContext = 'DirectDeposits';
                    }

                    // If this is a field label (not a number/date/account), update currentFieldLabel
                    // Uses centralized isFieldLabel() to prevent values from being treated as labels
                    // This prevents bugs where numeric values, dates, or masked account numbers
                    // (like "4,980.96" or "***6457") are incorrectly treated as field labels
                    //
                    // CRITICAL: Only update if we don't already have a field label from coordinate-based detection
                    // (passed as prevFieldLabel from parent). This prevents intermediate values like "C" from
                    // overwriting the correct row label "BANK OF" that was determined by getRowLabelFromCoordinates().
                    // 
                    // However, if prevFieldLabel was also set via this simple logic (not coordinate-based),
                    // we can update it. The key is that coordinate-detected labels from the array level
                    // should take precedence over simple string matching within objects.
                    if (!prevFieldLabel && isFieldLabel(trimmedValue)) {
                        currentFieldLabel = trimmedValue;
                    }

                    let newValue = value;

                    // Track which mappings were applied specially in text blocks
                    const speciallyHandledMappings = new Set<PiiScrubbingMapping>();

                    // For large text blocks, apply context-aware replacement by analyzing content
                    if (key === 'text' && value.length > 500) {
                        // This is likely a large text block - apply table-aware replacement
                        for (const mapping of mappings) {
                            if (mapping.fieldLabel && mapping.fieldLabel.toLowerCase() === 'sick') {
                                // For SICK mappings, only replace in Time Off section
                                const timeOffMatch = newValue.match(/Time Off[\s\S]*?(SICK\s+[\d.]+\s+[\d.]+)/);
                                if (timeOffMatch) {
                                    const regex = new RegExp(escapeRegExp(mapping.sourceValue), 'g');
                                    // Only replace in the Time Off section
                                    const timeOffStart = newValue.indexOf('Time Off');
                                    if (timeOffStart !== -1) {
                                        const beforeTimeOff = newValue.substring(0, timeOffStart);
                                        const afterTimeOffStart = newValue.substring(timeOffStart);
                                        // Find end marker - look for company info line
                                        const endMarker = afterTimeOffStart.match(/\n[A-Za-z]+ Inc\. \|/);
                                        const timeOffEnd = endMarker ? endMarker.index! : afterTimeOffStart.length;
                                        const timeOffSection = afterTimeOffStart.substring(0, timeOffEnd);
                                        const afterTimeOff = afterTimeOffStart.substring(timeOffEnd);

                                        const scrubbedTimeOff = timeOffSection.replace(regex, mapping.scrubbedValue);
                                        newValue = beforeTimeOff + scrubbedTimeOff + afterTimeOff;
                                        if (scrubbedTimeOff !== timeOffSection) {
                                            const matchCount = (scrubbedTimeOff.match(new RegExp(escapeRegExp(mapping.scrubbedValue), 'g')) || []).length -
                                                (timeOffSection.match(new RegExp(escapeRegExp(mapping.scrubbedValue), 'g')) || []).length;
                                            replacementCount += matchCount > 0 ? matchCount : 1;
                                            if (verbose) {
                                                console.log(`  Replaced in Time Off section: "${mapping.sourceValue}" => "${mapping.scrubbedValue}" [field: ${mapping.fieldLabel}]`);
                                            }
                                        }
                                        speciallyHandledMappings.add(mapping);
                                    }
                                }
                            }
                        }
                    }
                    // Three-pass replacement strategy for maximum accuracy:
                    // 1. Field label + table context + column header match (most specific)
                    // 2. Field label + column header match only (moderately specific)
                    // 3. No field label (least specific, fallback only if no better match exists in current context)

                    // Check if there are any APPLICABLE labeled mappings for this value
                    // A mapping is applicable if it matches and isn't excluded by table/field label/column header mismatch
                    const hasApplicableLabeledMappings = mappings.some(m => {
                        const isStrField = key === 'str';
                        const exactValueMatch = isStrField && trimmedValue === m.sourceValue;
                        if (isStrField && !exactValueMatch) return false;
                        const matches = newValue.match(new RegExp(escapeRegExp(m.sourceValue), 'g'));
                        if (!matches || !m.fieldLabel || !m.fieldLabel.trim()) return false;

                        // Exclude if there's a table context mismatch
                        if (m.excelTableContext && currentTableContext && m.excelTableContext !== currentTableContext) {
                            return false;
                        }

                        // Exclude if there's a field label mismatch
                        if (currentFieldLabel && m.fieldLabel.trim().toLowerCase() !== currentFieldLabel.trim().toLowerCase()) {
                            return false;
                        }

                        // Exclude if there's a column header mismatch
                        if (m.excelColumnHeader && currentColumnHeader && m.excelColumnHeader.toLowerCase() !== currentColumnHeader.toLowerCase()) {
                            return false;
                        }

                        return true;
                    });

                    // Pass 1: Apply mappings with exact field label + table context + column header matches (most specific)
                    for (const mapping of mappings) {
                        // Skip if this mapping was already handled specially for text blocks
                        if (speciallyHandledMappings.has(mapping)) {
                            continue;
                        }

                        // For 'str' fields, only match if the entire trimmed value matches exactly
                        // This prevents "116.6" from matching inside "116.60", which would leave a trailing "0"
                        const isStrField = key === 'str';
                        const exactValueMatch = isStrField && trimmedValue === mapping.sourceValue;

                        const regex = new RegExp(escapeRegExp(mapping.sourceValue), 'g');
                        const matches = newValue.match(regex);

                        // Skip if this is a str field and doesn't match exactly
                        if (isStrField && !exactValueMatch) {
                            continue;
                        }

                        if (matches) {
                            let shouldReplace = false;

                            // Only apply if we have field label AND table context match
                            // Also check column header if the mapping has one
                            if (mapping.fieldLabel && mapping.fieldLabel.trim() && mapping.excelTableContext && currentTableContext && currentFieldLabel) {
                                const fieldLabelMatch = mapping.fieldLabel.trim().toLowerCase() === currentFieldLabel.trim().toLowerCase();
                                const tableContextMatch = mapping.excelTableContext === currentTableContext;

                                // If mapping has a column header, require it to match
                                // This distinguishes CA Amount vs CA YTD
                                let columnHeaderMatch = true;
                                if (mapping.excelColumnHeader && currentColumnHeader) {
                                    columnHeaderMatch = mapping.excelColumnHeader.toLowerCase() === currentColumnHeader.toLowerCase();
                                } else if (mapping.excelColumnHeader && !currentColumnHeader) {
                                    // Mapping requires column header but we don't have one - skip
                                    columnHeaderMatch = false;
                                }

                                if (fieldLabelMatch && tableContextMatch && columnHeaderMatch) {
                                    shouldReplace = true;
                                } else {
                                    if (verbose) {
                                        const mismatchReason = !fieldLabelMatch ? 'field label mismatch' :
                                            !tableContextMatch ? 'table mismatch' : 'column header mismatch';
                                        console.log(`  [DEBUG] Skipped mapping (${mismatchReason}): mapping.fieldLabel="${mapping.fieldLabel}" currentFieldLabel="${currentFieldLabel}" excelTable="${mapping.excelTableContext}" jsonTable="${currentTableContext}" mappingColHeader="${mapping.excelColumnHeader || '(none)'}" jsonColHeader="${currentColumnHeader || '(none)'}" value="${value}" mapping="${mapping.sourceValue}"=>"${mapping.scrubbedValue}"`);
                                    }
                                }
                            }

                            if (shouldReplace) {
                                newValue = newValue.replace(regex, mapping.scrubbedValue);
                                mapping.appliedCount = (mapping.appliedCount || 0) + matches.length;
                                replacementCount += matches.length;
                                if (verbose) {
                                    const labelInfo = mapping.fieldLabel ? ` [field: ${mapping.fieldLabel}]` : '';
                                    const colHeaderInfo = mapping.excelColumnHeader ? ` {col: ${mapping.excelColumnHeader}}` : '';
                                    const excelTableInfo = mapping.excelTableContext ? ` [Excel: ${mapping.excelTableContext}]` : '';
                                    const jsonTableInfo = currentTableContext ? ` [JSON: ${currentTableContext}]` : '';
                                    console.log(`  Replaced ${matches.length}x in \"${key}\": \"${mapping.sourceValue}\" => \"${mapping.scrubbedValue}\"${labelInfo}${colHeaderInfo}${excelTableInfo}${jsonTableInfo}`);
                                }
                                break; // Found exact match, don't continue
                            }
                        }
                    }

                    // Pass 2: Apply mappings with field label match (no table context required)
                    for (const mapping of mappings) {
                        if (speciallyHandledMappings.has(mapping)) {
                            continue;
                        }

                        const isStrField = key === 'str';
                        const exactValueMatch = isStrField && trimmedValue === mapping.sourceValue;
                        if (isStrField && !exactValueMatch) {
                            continue;
                        }

                        const regex = new RegExp(escapeRegExp(mapping.sourceValue), 'g');
                        const matches = newValue.match(regex);

                        if (matches) {
                            let shouldReplace = false;

                            // Apply if field label matches AND column header matches (if mapping has one)
                            if (mapping.fieldLabel && mapping.fieldLabel.trim() && currentFieldLabel &&
                                mapping.fieldLabel.trim().toLowerCase() === currentFieldLabel.trim().toLowerCase()) {

                                // Check column header if the mapping has one
                                let columnHeaderOk = true;
                                if (mapping.excelColumnHeader && currentColumnHeader) {
                                    columnHeaderOk = mapping.excelColumnHeader.toLowerCase() === currentColumnHeader.toLowerCase();
                                } else if (mapping.excelColumnHeader && !currentColumnHeader) {
                                    // Mapping requires column header but we don't have one - skip in Pass 2
                                    columnHeaderOk = false;
                                }

                                if (columnHeaderOk) {
                                    shouldReplace = true;
                                    if (verbose) {
                                        console.log(`  [DEBUG] Field label match: mapping.fieldLabel="${mapping.fieldLabel}" currentFieldLabel="${currentFieldLabel}" tableContext="${currentTableContext || '(none)'}" colHeader="${currentColumnHeader || '(none)'}" value="${value}" mapping="${mapping.sourceValue}"=>"${mapping.scrubbedValue}"`);
                                    }
                                }
                            }

                            if (shouldReplace) {
                                newValue = newValue.replace(regex, mapping.scrubbedValue);
                                mapping.appliedCount = (mapping.appliedCount || 0) + matches.length;
                                replacementCount += matches.length;
                                if (verbose) {
                                    const labelInfo = mapping.fieldLabel ? ` [field: ${mapping.fieldLabel}]` : '';
                                    const colHeaderInfo = mapping.excelColumnHeader ? ` {col: ${mapping.excelColumnHeader}}` : '';
                                    const excelTableInfo = mapping.excelTableContext ? ` [Excel: ${mapping.excelTableContext}]` : '';
                                    const jsonTableInfo = currentTableContext ? ` [JSON: ${currentTableContext}]` : '';
                                    console.log(`  Replaced ${matches.length}x in \"${key}\": \"${mapping.sourceValue}\" => \"${mapping.scrubbedValue}\"${labelInfo}${colHeaderInfo}${excelTableInfo}${jsonTableInfo}`);
                                }
                                break;
                            }
                        }
                    }

                    // Pass 3: Apply mappings without field labels (only if no applicable labeled mappings exist for this value)
                    if (!hasApplicableLabeledMappings) {
                        for (const mapping of mappings) {
                            if (speciallyHandledMappings.has(mapping)) {
                                continue;
                            }

                            const isStrField = key === 'str';
                            const exactValueMatch = isStrField && trimmedValue === mapping.sourceValue;
                            if (isStrField && !exactValueMatch) {
                                continue;
                            }

                            const regex = new RegExp(escapeRegExp(mapping.sourceValue), 'g');
                            const matches = newValue.match(regex);

                            if (matches && (!mapping.fieldLabel || !mapping.fieldLabel.trim())) {
                                newValue = newValue.replace(regex, mapping.scrubbedValue);
                                mapping.appliedCount = (mapping.appliedCount || 0) + matches.length;
                                replacementCount += matches.length;
                                if (verbose) {
                                    const excelTableInfo = mapping.excelTableContext ? ` [Excel: ${mapping.excelTableContext}]` : '';
                                    const jsonTableInfo = currentTableContext ? ` [JSON: ${currentTableContext}]` : '';
                                    console.log(`  Replaced ${matches.length}x in \"${key}\": \"${mapping.sourceValue}\" => \"${mapping.scrubbedValue}\"${excelTableInfo}${jsonTableInfo}`);
                                }
                                break;
                            }
                        }
                    }

                    // Pass 4: Apply standalone matches only if value wasn't already replaced
                    // Check if the original value still exists (wasn't replaced)
                    for (const mapping of mappings) {
                        if (speciallyHandledMappings.has(mapping)) {
                            continue;
                        }

                        // For 'str' fields, only match if the entire trimmed value matches exactly
                        const isStrField = key === 'str';
                        const exactValueMatch = isStrField && trimmedValue === mapping.sourceValue;

                        // Skip if this is a str field and doesn't match exactly
                        if (isStrField && !exactValueMatch) {
                            continue;
                        }

                        const regex = new RegExp(escapeRegExp(mapping.sourceValue), 'g');
                        const matches = newValue.match(regex);
                        if (matches && mapping.fieldLabel && mapping.fieldLabel.trim()) {
                            // Only consider standalone matches (where field label doesn't match)
                            if (!currentFieldLabel || mapping.fieldLabel.trim().toLowerCase() !== currentFieldLabel.trim().toLowerCase()) {
                                // CRITICAL: Don't apply standalone exception if there's a table context mismatch
                                // This prevents GROUP TE (Earnings) from replacing values in GROUP TERM LIFE CALCULA (Deductions)
                                if (mapping.excelTableContext && currentTableContext &&
                                    mapping.excelTableContext !== currentTableContext) {
                                    if (verbose) {
                                        console.log(`  [DEBUG] Skipped standalone match (table mismatch): mapping.fieldLabel="${mapping.fieldLabel}" excelTable="${mapping.excelTableContext}" jsonTable="${currentTableContext}" currentFieldLabel="${currentFieldLabel}" value="${trimmedValue}" mapping="${mapping.sourceValue}"=>"${mapping.scrubbedValue}"`);
                                    }
                                    continue;
                                }

                                // EXCEPTION: For small standalone values (< 100 chars) that match exactly, apply as fallback
                                // This handles cases like "PO BOX 121270" appearing as standalone str values
                                // Only applies when there's no table context mismatch
                                // CRITICAL: Exclude simple numeric values (like "24.00", "100.00") which are too ambiguous
                                // and commonly appear in multiple contexts with different meanings
                                const isSimpleNumeric = /^[\d,.$%-]+$/.test(trimmedValue);
                                if (trimmedValue.length < 100 && trimmedValue === mapping.sourceValue && !isSimpleNumeric) {
                                    newValue = newValue.replace(regex, mapping.scrubbedValue);
                                    mapping.appliedCount = (mapping.appliedCount || 0) + matches.length;
                                    replacementCount += matches.length;
                                    if (verbose) {
                                        const labelInfo = mapping.fieldLabel ? ` [field: ${mapping.fieldLabel}]` : '';
                                        const excelTableInfo = mapping.excelTableContext ? ` [Excel: ${mapping.excelTableContext}]` : '';
                                        const jsonTableInfo = currentTableContext ? ` [JSON: ${currentTableContext}]` : '';
                                        console.log(`  [DEBUG] Allowing standalone exact match: mapping.fieldLabel="${mapping.fieldLabel}" currentFieldLabel="${currentFieldLabel}" value="${trimmedValue}" mapping="${mapping.sourceValue}"=>"${mapping.scrubbedValue}"`);
                                        console.log(`  Replaced ${matches.length}x in \"${key}\": \"${mapping.sourceValue}\" => \"${mapping.scrubbedValue}\"${labelInfo}${excelTableInfo}${jsonTableInfo}`);
                                    }
                                    break; // Only apply first standalone match
                                } else if (verbose) {
                                    const skipReason = isSimpleNumeric ? 'simple numeric value' : 'context mismatch';
                                    console.log(`  [DEBUG] Skipped mapping (${skipReason}): mapping.fieldLabel="${mapping.fieldLabel}" currentFieldLabel="${currentFieldLabel}" tableContext="${currentTableContext || '(none)'}" value="${value}" mapping="${mapping.sourceValue}"=>"${mapping.scrubbedValue}"`);
                                }
                            }
                        }
                    }
                    obj[key] = newValue;
                } else if (typeof value === 'object' && value !== null) {
                    replacementCount += scrubJsonObject(value, mappings, verbose, context, currentFieldLabel, currentTableContext, currentColumnHeader);
                }
            }
        }
    }
    return replacementCount;
}

/**
 * Escape special regex characters in a string
 */
function escapeRegExp(string: string): string {
    return string.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Main entry point for the paystub parser CLI
 */
export async function main(args?: string[]): Promise<void> {
    const options = parseCommandLine(args);

    if (options.verbose) {
        console.log('Paystub Parser - Starting...');
        console.log('Options:', JSON.stringify(options, null, 2));
    }

    try {
        // Handle JSON simplification mode for test fixtures
        if (options.testFixturesSimplifyJson) {
            await handleJsonSimplification(options);
            return;
        }

        // Handle PII scrubbing mode for test fixtures
        if (options.testFixturesScrubPii) {
            await handlePiiScrubbing(options);
            return;
        }

        // Handle test fixture generation mode
        if (options.testFixturesGenerate) {
            await handleTestFixtureGeneration(options);
            return;
        }

        // Ensure we have at least one way to locate input
        if (!options.directory && !options.file && !options.inputRawPdfFile) {
            throw new Error('You must provide either --directory, --file, or --input:raw_pdf');
        }

        // Validate directory exists unless using a raw PDF input file override
        if (!options.inputRawPdfFile && options.directory) {
            await validateDirectory(options.directory);
        }

        // Determine which files to process
        const filesToProcess = options.inputRawPdfFile
            ? [options.inputRawPdfFile]
            : await getFilesToProcess(options);

        if (filesToProcess.length === 0) {
            console.warn('No files found to process');
            return;
        }

        if (options.verbose) {
            console.log(`Found ${filesToProcess.length} file(s) to process`);
            filesToProcess.forEach(file => console.log(`  - ${file}`));
        }

        // Load extraction rules if not in raw output mode
        let rules = null;
        if (!options.outputRawText && !options.outputRawPdf && !options.outputUnprocessedTableText && !options.outputUnprocessedTableTextPadded) {
            const rulesPath = options.payDataRegexParsingRules || 'src/regex.rules.json';
            rules = await loadRules(rulesPath);
            if (options.verbose) {
                console.log(`Loaded extraction rules from: ${rulesPath}`);
            }
        }

        // Process each file
        const results: PaystubData[] = [];
        const rawTexts: Array<{ file: string; text: string }> = [];
        const unprocessedTexts: Array<{ file: string; text: string }> = [];
        const unformattedDataList: Array<{ file: string; data: Record<string, any> }> = [];
        const extractedDataList: Array<{ file: string; data: Record<string, any> }> = [];
        const rawPdfObjects: Array<{ file: string; data: any }> = [];

        for (const filePath of filesToProcess) {
            try {
                if (options.verbose) {
                    console.log(`\nProcessing: ${basename(filePath)}`);
                }

                if (options.inputRawPdfFile) {
                    // Read pre-extracted raw PDF JSON
                    const jsonRaw = await readFile(filePath, 'utf8');
                    const rawObj = JSON.parse(jsonRaw);

                    // Determine which text to use based on output mode
                    let text: string;
                    if (options.outputRawText) {
                        // For raw text output, use simple reconstruction
                        text = rawObj?.text?.text;
                        if (!text && Array.isArray(rawObj?.pagesDetailed)) {
                            text = buildTextFromPagesDetailed(rawObj.pagesDetailed);
                        }
                        if (!text) {
                            throw new Error('Invalid raw PDF content: missing text or pagesDetailed');
                        }
                        text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
                        rawTexts.push({ file: basename(filePath), text });
                    } else if (options.outputUnprocessedTableText || options.outputUnprocessedTableTextPadded || rules) {
                        // For unprocessed text or extraction, process pagesDetailed through table parsing
                        // This allows PII to be scrubbed from the pagesDetailed data while still getting
                        // properly formatted table output
                        if (!Array.isArray(rawObj?.pagesDetailed)) {
                            throw new Error('Invalid raw PDF content: missing pagesDetailed for table processing');
                        }

                        // Process through table parsing logic using the structured page data
                        const { processRawPdfPages } = await import('./parser.js');
                        text = processRawPdfPages(rawObj.pagesDetailed, options.verbose, options.parsingTableContentBoundaryTolerance, options.outputUnprocessedTableTextPadded);
                        text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

                        if (options.outputUnprocessedTableText || options.outputUnprocessedTableTextPadded) {
                            unprocessedTexts.push({ file: basename(filePath), text });
                        } else if (options.outputUnformatted && rules) {
                            const extractedData = extractPayData(text, rules, options.verbose);
                            unformattedDataList.push({ file: basename(filePath), data: extractedData });
                            extractedDataList.push({ file: basename(filePath), data: extractedData });
                            if (options.verbose) {
                                console.log('\n--- Extracted Pay Data (Unformatted) ---');
                                console.log(JSON.stringify(extractedData, null, 2));
                                console.log('--- End Extracted Pay Data ---\n');
                            }
                        } else if (rules) {
                            const extractedData = extractPayData(text, rules, options.verbose);
                            extractedDataList.push({ file: basename(filePath), data: extractedData });
                            if (options.verbose) {
                                console.log('\n--- Extracted Pay Data ---');
                                console.log(JSON.stringify(extractedData, null, 2));
                                console.log('--- End Extracted Pay Data ---\n');
                            }
                        }
                    } else {
                        // No output mode specified - shouldn't reach here but handle it
                        throw new Error('No output mode specified for raw_pdf input');
                    }
                } else if (options.outputRawPdf) {
                    const buffer = await readFile(filePath);
                    const fullObj = await extractRawPdfData(buffer, options.outputRawPdfIncludeBinary);
                    rawPdfObjects.push({ file: basename(filePath), data: fullObj });
                } else {
                    // Load raw PDF text
                    let text = await loadPdfContent(filePath, {
                        horizontalLines: options.pdfContentIncludeHorizontalLines,
                        rawText: options.pdfContentRawText,
                        verbose: options.verbose,
                        padColumns: options.outputUnprocessedTableTextPadded,
                        tableContentBoundaryTolerance: options.parsingTableContentBoundaryTolerance
                    });

                    // Normalize line breaks to \n for easier regex matching
                    text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

                    if (options.outputRawText) {
                        // Store raw text for output
                        rawTexts.push({ file: basename(filePath), text });
                    } else if (options.outputUnprocessedTableText || options.outputUnprocessedTableTextPadded) {
                        // Store parsed/table-formatted text for output (before regex extraction)
                        unprocessedTexts.push({ file: basename(filePath), text });
                    } else if (options.outputUnformatted) {
                        // Extract and store unformatted pay data using rules
                        if (rules) {
                            const extractedData = extractPayData(text, rules, options.verbose);
                            unformattedDataList.push({ file: basename(filePath), data: extractedData });
                            extractedDataList.push({ file: basename(filePath), data: extractedData });

                            // Output to console for debugging
                            if (options.verbose) {
                                console.log('\n--- Extracted Pay Data (Unformatted) ---');
                                console.log(JSON.stringify(extractedData, null, 2));
                                console.log('--- End Extracted Pay Data ---\n');
                            }
                        }
                    } else {
                        // Extract structured data using rules
                        if (rules) {
                            const extractedData = extractPayData(text, rules, options.verbose);
                            extractedDataList.push({ file: basename(filePath), data: extractedData });

                            // Output to console for debugging
                            if (options.verbose) {
                                console.log('\n--- Extracted Pay Data ---');
                                console.log(JSON.stringify(extractedData, null, 2));
                                console.log('--- End Extracted Pay Data ---\n');
                            }
                        }
                    }
                }

                if (options.verbose) {
                    console.log(`  ✓ Successfully parsed`);
                }
            } catch (error) {
                const errorMsg = error instanceof Error ? error.message : String(error);
                console.error(`  ✗ Failed: ${errorMsg}`);

                if (!options.continue) {
                    throw error;
                }
            }
        }

        // Output precedence: raw PDF object > raw text
        if (options.outputRawPdf) {
            const content = rawPdfObjects.length === 1
                ? JSON.stringify(rawPdfObjects[0].data, null, 2)
                : rawPdfObjects.map(o => `===== ${o.file} =====\n${JSON.stringify(o.data, null, 2)}`).join('\n\n');
            if (options.outputConsole) {
                console.log('\n--- Raw PDF Object Start ---');
                console.log(content);
                console.log('--- Raw PDF Object End ---');
            } else {
                const targetName = options.outputFile || 'raw_pdf.json';
                const resolvedPath = resolveOutputPath(targetName, options.directory);
                await writeFile(resolvedPath, content, 'utf8');
                console.log(`\nRaw PDF object written to: ${resolvedPath}`);
            }
        } else if (options.outputRawText) {
            const content = rawTexts.length === 1
                ? rawTexts[0].text
                : rawTexts.map(rt => `===== ${rt.file} =====\n${rt.text}`).join('\n\n');
            if (options.outputConsole) {
                console.log('\n--- Raw PDF Text Start ---');
                console.log(content);
                console.log('--- Raw PDF Text End ---');
            } else {
                const targetName = options.outputFile || 'output.json';
                const resolvedPath = resolveOutputPath(targetName, options.directory);
                await writeFile(resolvedPath, content, 'utf8');
                console.log(`\nRaw PDF text written to: ${resolvedPath}`);
            }
        } else if (options.outputUnprocessedTableText || options.outputUnprocessedTableTextPadded) {
            const content = unprocessedTexts.length === 1
                ? unprocessedTexts[0].text
                : unprocessedTexts.map(ut => `===== ${ut.file} =====\n${ut.text}`).join('\n\n');
            if (options.outputConsole) {
                console.log('\n--- Unprocessed PDF Text Start ---');
                console.log(content);
                console.log('--- Unprocessed PDF Text End ---');
            } else {
                const targetName = options.outputFile || 'output.json';
                const resolvedPath = resolveOutputPath(targetName, options.directory);
                await writeFile(resolvedPath, content, 'utf8');
                console.log(`\nUnprocessed PDF text written to: ${resolvedPath}`);
            }
        } else if (options.outputUnformatted) {
            const content = unformattedDataList.length === 1
                ? JSON.stringify(unformattedDataList[0].data, null, 2)
                : unformattedDataList.map(ud => `===== ${ud.file} =====\n${JSON.stringify(ud.data, null, 2)}`).join('\n\n');
            if (options.outputConsole) {
                console.log('\n--- Unformatted Pay Data Start ---');
                console.log(content);
                console.log('--- Unformatted Pay Data End ---');
            } else {
                const targetName = options.outputFile || 'unformatted_data.json';
                const resolvedPath = resolveOutputPath(targetName, options.directory);
                await writeFile(resolvedPath, content, 'utf8');
                console.log(`\nUnformatted pay data written to: ${resolvedPath}`);
            }
        } else if (extractedDataList.length > 0) {
            // Sort extracted data by check date (descending) and check number (descending)
            // Most recent date first, then higher check number first
            extractedDataList.sort((a, b) => {
                // Parse check dates (format: "July 3, 2025" etc)
                const dateA = a.data.check?.check_date ? new Date(a.data.check.check_date) : new Date(0);
                const dateB = b.data.check?.check_date ? new Date(b.data.check.check_date) : new Date(0);

                // Sort by date descending (most recent first)
                if (dateA.getTime() !== dateB.getTime()) {
                    return dateB.getTime() - dateA.getTime();
                }

                // If dates are equal, sort by check number descending (higher numbers first)
                const checkNumA = parseInt(a.data.check?.check_number || '0', 10);
                const checkNumB = parseInt(b.data.check?.check_number || '0', 10);
                return checkNumB - checkNumA;
            });

            // Output extracted pay data in requested format (CSV or JSON)
            if (options.outputCsv) {
                const csvContent = formatPayDataAsCSV(extractedDataList, true);
                if (options.outputConsole) {
                    console.log('\n--- Pay Data CSV Start ---');
                    console.log(csvContent);
                    console.log('--- Pay Data CSV End ---');
                } else {
                    const targetName = options.outputFile || options.output || 'output.csv';
                    const resolvedPath = resolveOutputPath(targetName, options.directory);
                    await writeFile(resolvedPath, csvContent, 'utf8');
                    console.log(`\nPay data CSV written to: ${resolvedPath}`);
                }
            } else if (options.outputJson) {
                // JSON format
                const content = extractedDataList.length === 1
                    ? JSON.stringify(extractedDataList[0].data, null, 2)
                    : JSON.stringify(extractedDataList.map(ed => ed.data), null, 2);
                if (options.outputConsole) {
                    console.log('\n--- Pay Data JSON Start ---');
                    console.log(content);
                    console.log('--- Pay Data JSON End ---');
                } else {
                    const targetName = options.outputFile || options.output || 'output.json';
                    const resolvedPath = resolveOutputPath(targetName, options.directory);
                    await writeFile(resolvedPath, content, 'utf8');
                    console.log(`\nPay data JSON written to: ${resolvedPath}`);
                }
            } else if (options.outputExcel) {
                // Excel format
                if (options.outputConsole) {
                    console.warn('\nWarning: --output:excel cannot be used with --output:console (Excel files must be written to disk)');
                    console.log('Writing to default file: output.xlsx');
                }
                const targetName = options.outputFile || options.output || 'output.xlsx';
                const resolvedPath = resolveOutputPath(targetName, options.directory);
                writePayDataAsExcel(extractedDataList, resolvedPath);
                console.log(`\nPay data Excel file written to: ${resolvedPath}`);
            }
        }

        // Summary (structured parse currently not implemented, so results may be empty)
        console.log(`\nProcessed ${options.outputRawPdf ? rawPdfObjects.length : options.outputRawText ? rawTexts.length : options.outputUnprocessedTableText || options.outputUnprocessedTableTextPadded ? unprocessedTexts.length : options.outputUnformatted ? unformattedDataList.length : extractedDataList.length || results.length} of ${filesToProcess.length} file(s)`);

    } catch (error) {
        console.error('Error:', error instanceof Error ? error.message : String(error));
        process.exit(1);
    }
}

/**
 * Validates that the provided path is a valid directory
 * @param directoryPath - Path to validate
 * @throws Error if path does not exist or is not a directory
 */
async function validateDirectory(directoryPath: string): Promise<void> {
    try {
        const dirStats = await stat(directoryPath);
        if (!dirStats.isDirectory()) {
            throw new Error(`Path is not a directory: ${directoryPath}`);
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            throw new Error(`Directory does not exist: ${directoryPath}`);
        }
        throw error;
    }
}

function parseCommandLine(args: string[] | undefined): CliArgs {
    program
        .name('paystub-parser')
        .description('Parse PDF paystubs and extract structured financial data')
        .option('-d, --directory <path>', 'Directory containing paystub PDF files (optional if --file is a full/relative path)')
        .option('--file <files...>', 'Specific file(s) to parse (absolute path, relative to CWD, or relative to --directory)')
        .option('--input:raw_pdf <path>', 'Use previously extracted raw PDF JSON as input instead of reading PDF')
        .option('--file-pattern <regex>', 'Regex pattern to filter files')
        .option('--file-pattern-flags <flags>', 'Regex flags (e.g., "i", "im")')
        .option('--pay-data:regex-parsing-rules <path>', 'JSON file with regex parsing rules', 'src/regex.rules.json')
        .option('--parsing:table_content_boundary_tolerance <pixels>', 'Tolerance in pixels for table content boundary (right edge)', '5')
        .option('--pdf-content:include-horizontal-lines', 'Include horizontal line markers in extracted text', false)
        .option('--pdf-content:raw-text', 'Use pdf-parse default text extraction (no custom grouping)', false)
        .option('--output:file <path>', 'Output file path/name for raw or structured data')
        .option('--output:raw_text', 'Write raw parsed PDF text to output file (no data filtering)', false)
        .option('--output:raw_pdf', 'Output pdf-parse content object without binary (metadata + structured data)', false)
        .option('--output:raw_pdf_include_binary', 'Include binaryBase64 in raw_pdf output (for complete reproduction)', false)
        .option('--output:unprocessed_table_text', 'Output parsed table text without regex extraction', false)
        .option('--output:unprocessed_table_text_padded', 'Output parsed table text with column-aligned padding', false)
        .option('--output:unformatted', 'Output raw pay data object from regex extraction (unformatted)', false)
        .option('--output:console', 'Output raw parsed PDF text or raw PDF object to console instead of file', false)
        .option('--output:csv', 'Output extracted pay data in CSV format (default if no output mode specified)', false)
        .option('--output:json', 'Output extracted pay data in JSON format', false)
        .option('--output:excel', 'Output extracted pay data in Excel (.xlsx) format', false)
        .option('-o, --output <path>', 'Output file path')
        .option('-v, --verbose', 'Verbose logging', false)
        .option('--continue', 'Continue on errors during batch processing', false)
        .option('--test:fixtures:scrub_pii', 'Scrub PII from test fixture files for safe testing', false)
        .option('--test:fixtures:scrub_pii_source <path>', 'Path to Excel file containing PII scrubbing data')
        .option('--test:fixtures:scrub_pii_paystub <name>', 'Name of paystub in source file to use for PII scrubbing')
        .option('--test:fixtures:scrub_pii_target <files...>', 'Test fixture file(s) to scrub (.json or .txt)')
        .option('--test:fixtures:simplify_json <files...>', 'Simplify JSON fixture files by removing position/style properties')
        .option('--test:fixtures:generate', 'Generate test fixtures from source paystub PDF (requires --file and --test:fixtures:scrub_pii_source)', false);

    program.parse(args || process.argv);
    const rawOpts = program.opts<Record<string, any>>();
    // Normalize commander keys that include ':' into camelCase properties we use in code
    const options: CliArgs = {
        ...(rawOpts as any),
        pdfContentIncludeHorizontalLines: rawOpts['pdfContent:includeHorizontalLines'] ?? rawOpts.pdfContentIncludeHorizontalLines ?? false,
        pdfContentRawText: rawOpts['pdfContent:rawText'] ?? rawOpts.pdfContentRawText ?? false,
        payDataRegexParsingRules: rawOpts['payData:regexParsingRules'] ?? rawOpts.payDataRegexParsingRules ?? 'src/regex.rules.json',
        parsingTableContentBoundaryTolerance: parseInt(rawOpts['parsing:table_content_boundary_tolerance'] || rawOpts.parsingTableContentBoundaryTolerance || '5', 10),
        outputFile: rawOpts['output:file'] ?? rawOpts.outputFile,
        outputRawText: rawOpts['output:raw_text'] ?? rawOpts.outputRawText ?? false,
        outputUnprocessedTableText: rawOpts['output:unprocessed_table_text'] ?? rawOpts.outputUnprocessedTableText ?? false,
        outputUnprocessedTableTextPadded: rawOpts['output:unprocessed_table_text_padded'] ?? rawOpts.outputUnprocessedTableTextPadded ?? false,
        outputUnformatted: rawOpts['output:unformatted'] ?? rawOpts.outputUnformatted ?? false,
        outputConsole: rawOpts['output:console'] ?? rawOpts.outputConsole ?? false,
        outputCsv: rawOpts['output:csv'] ?? rawOpts.outputCsv ?? false,
        outputJson: rawOpts['output:json'] ?? rawOpts.outputJson ?? false,
        outputExcel: rawOpts['output:excel'] ?? rawOpts.outputExcel ?? false,
        outputRawPdf: rawOpts['output:raw_pdf'] ?? rawOpts.outputRawPdf ?? false,
        outputRawPdfIncludeBinary: rawOpts['output:raw_pdf_include_binary'] ?? rawOpts.outputRawPdfIncludeBinary ?? false,
        inputRawPdfFile: rawOpts['input:raw_pdf'] ?? rawOpts.inputRawPdf ?? undefined,
        testFixturesScrubPii: rawOpts['test:fixtures:scrub_pii'] ?? rawOpts.testFixturesScrubPii ?? false,
        testFixturesScrubPiiSource: rawOpts['test:fixtures:scrub_pii_source'] ?? rawOpts.testFixturesScrubPiiSource ?? undefined,
        testFixturesScrubPiiPaystub: rawOpts['test:fixtures:scrub_pii_paystub'] ?? rawOpts.testFixturesScrubPiiPaystub ?? undefined,
        testFixturesScrubPiiTarget: rawOpts['test:fixtures:scrub_pii_target'] ?? rawOpts.testFixturesScrubPiiTarget ?? undefined,
        testFixturesSimplifyJson: rawOpts['test:fixtures:simplify_json'] ?? rawOpts.testFixturesSimplifyJson ?? undefined,
        testFixturesGenerate: rawOpts['test:fixtures:generate'] ?? rawOpts.testFixturesGenerate ?? false,
    } as CliArgs;

    // If user requests include-binary for raw PDF, imply raw PDF output mode
    if (options.outputRawPdfIncludeBinary && !options.outputRawPdf) {
        options.outputRawPdf = true;
    }

    // If no specific output mode is specified, default to CSV format
    const hasOutputMode = options.outputRawPdf || options.outputRawText ||
        options.outputUnprocessedTableText || options.outputUnprocessedTableTextPadded || options.outputUnformatted ||
        options.outputCsv || options.outputJson || options.outputExcel;
    if (!hasOutputMode) {
        options.outputCsv = true;
    } return options;
}

/**
 * Determine which files to process based on CLI arguments
 */
async function getFilesToProcess(options: CliArgs): Promise<string[]> {
    // If --file is specified, resolve it intelligently
    if (options.file && options.file.length > 0) {
        const resolvedFiles: string[] = [];
        for (const file of options.file) {
            let filePath = file;
            if (!isAbsolute(filePath)) {
                // If a directory is provided, resolve relative to it; otherwise use as given (relative to CWD)
                filePath = options.directory ? join(options.directory, filePath) : filePath;
            }
            const fileStats = await stat(filePath).catch(() => null);
            if (!fileStats || !fileStats.isFile()) {
                throw new Error(`Specified file not found or not a file: ${filePath}`);
            }
            resolvedFiles.push(filePath);
        }
        return resolvedFiles;
    }

    // If no directory is provided, we cannot do batch processing
    if (!options.directory) {
        throw new Error('Batch processing requires --directory when --file is not provided');
    }

    // Read all files in directory
    const dir = options.directory!;
    const allFiles = await readdir(dir);
    let pdfFiles = allFiles
        .filter(file => file.toLowerCase().endsWith('.pdf'))
        .map(file => join(dir, file));

    // Apply file pattern filter if specified
    if (options.filePattern) {
        const flags = options.filePatternFlags || '';
        const pattern = new RegExp(options.filePattern, flags);

        pdfFiles = pdfFiles.filter(filePath => {
            const fileName = basename(filePath);
            return pattern.test(fileName);
        });

        if (options.verbose) {
            console.log(`Applied pattern: ${options.filePattern} with flags: ${flags || 'none'}`);
        }
    }

    return pdfFiles;
}

function resolveOutputPath(targetName: string, directory?: string): string {
    // If targetName appears to be just a filename (no path separators) join with directory
    if (directory && !/[\/\\]/.test(targetName) && !isAbsolute(targetName)) {
        return join(directory, targetName);
    }
    return targetName;
}

// Build a simple text output from pagesDetailed structure in a raw PDF JSON
function buildTextFromPagesDetailed(pagesDetailed: Array<any>): string {
    const horizontalLineMarker = '[═══ HORIZONTAL LINE ═══]';
    const lines: string[] = [];
    for (const page of pagesDetailed) {
        const items = Array.isArray(page.textItems) ? page.textItems : [];
        // Group items by Y (descending), then by X ascending
        const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
        const rows: { y: number; parts: string[] }[] = [];
        const yTol = 3;
        for (const it of sorted) {
            const last = rows[rows.length - 1];
            if (last && Math.abs(last.y - it.y) <= yTol) {
                last.parts.push(it.str ?? '');
            } else {
                rows.push({ y: it.y, parts: [it.str ?? ''] });
            }
        }
        const pageText = rows.map(r => r.parts.join(' ').replace(/\s+/g, ' ').trim()).filter(Boolean);
        // Insert horizontal rule markers based on provided rules
        const rules = Array.isArray(page.horizontalRules) ? page.horizontalRules : [];
        const ruleYs = rules.map((r: any) => r.y).sort((a: number, b: number) => b - a);
        // Merge rules with text lines by approximate Y order: for simplicity, append markers near matching rows
        for (let i = 0; i < pageText.length; i++) {
            const rowY = rows[i]?.y;
            if (rowY === undefined) continue;
            // If a rule exists within tolerance near this rowY, insert a marker line above it
            const idx = ruleYs.findIndex((y: number) => Math.abs(y - rowY) <= yTol);
            if (idx !== -1) {
                lines.push(horizontalLineMarker);
                ruleYs.splice(idx, 1);
            }
            lines.push(pageText[i]);
        }
        // Append any remaining rules at the end of the page (rare)
        for (const _ of ruleYs) {
            lines.push(horizontalLineMarker);
        }
        lines.push(`\n-- ${page.number} of ${pagesDetailed.length} --\n`);
    }
    return lines.join('\n');
}

// Execute if run directly
if (require.main === module) {
    main().catch(error => {
        console.error('Fatal error:', error);
        process.exit(1);
    });
}
