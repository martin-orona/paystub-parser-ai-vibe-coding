/**
 * Excel Table Detection Module
 * 
 * Provides reusable logic for determining which table a given Excel cell belongs to.
 * Tables in the paystub Excel layout include:
 * - Earnings (columns A-E, rows 0-4)
 * - Deductions (columns A-E or F-K depending on layout)
 * - Taxes (columns A-E)
 * - DirectDeposits (columns F-K, with summary at top and main table in body)
 * - TimeOff (columns F-K)
 */

import * as XLSX from 'xlsx';

export type TableName = 'Earnings' | 'Deductions' | 'Taxes' | 'DirectDeposits' | 'TimeOff' | '';

export interface ExcelTableContext {
    /** Map of column index to table name */
    columnTableMap: Map<number, TableName>;
    /** Map of column index to column header (Amount, YTD, etc.) */
    columnHeaderMap: Map<number, string>;
}

/**
 * Known table headers that trigger table detection
 */
const TABLE_HEADERS: Record<string, { table: TableName; columns: number[] }[]> = {
    'Earnings': [{ table: 'Earnings', columns: [0, 1, 2, 3, 4] }],
    'Rate': [{ table: 'Earnings', columns: [0, 1, 2, 3, 4] }],
    'Hours': [{ table: 'Earnings', columns: [0, 1, 2, 3, 4] }],
    'Deductions': [
        { table: 'Deductions', columns: [0, 1, 2, 3, 4] },      // Left side
        { table: 'Deductions', columns: [5, 6, 7, 8, 9, 10] }   // Right side
    ],
    'Taxes': [{ table: 'Taxes', columns: [0, 1, 2, 3, 4] }],
    'Direct Deposits': [{ table: 'DirectDeposits', columns: [5, 6, 7, 8, 9, 10] }],
    'Type': [{ table: 'DirectDeposits', columns: [5, 6, 7, 8, 9, 10] }],
    'Account': [{ table: 'DirectDeposits', columns: [5, 6, 7, 8, 9, 10] }],
    'Time Off': [{ table: 'TimeOff', columns: [5, 6, 7, 8, 9, 10] }],
    'Available to Use': [{ table: 'TimeOff', columns: [5, 6, 7, 8, 9, 10] }],
    'Plan Year Used': [{ table: 'TimeOff', columns: [5, 6, 7, 8, 9, 10] }],
};

/**
 * Column headers that help distinguish same-value cells in different columns
 */
const COLUMN_HEADERS = ['Amount', 'YTD', 'Rate', 'Hours', 'Type', 'Account', 'Available', 'Plan Year', 'Used'];

/**
 * Minimum relative row number for main table region.
 * Rows before this are considered summary/header area.
 * 
 * Excel layout: There are TWO Direct Deposits tables in each paystub section:
 * 1. Summary table (relative rows ~6-10): Quick reference in the header
 * 2. Main table (relative rows ~25+): Full details in the body
 */
const MAIN_TABLE_REGION_START = 20;

/**
 * Determines if a row is in the main table region (vs summary region)
 * @param row - Absolute row number (0-indexed)
 * @param dataStartRow - Row where data starts (after "Source Data" header)
 * @returns true if this row is in the main table region
 */
export function isMainTableRegion(row: number, dataStartRow: number): boolean {
    const relativeRow = row - dataStartRow;
    return relativeRow >= MAIN_TABLE_REGION_START;
}

/**
 * Detects table headers in a row and returns table assignments for columns
 * @param worksheet - XLSX worksheet
 * @param row - Row number to scan (0-indexed)
 * @param dataStartRow - Row where data starts (for determining main vs summary region)
 * @returns Object with column-to-table mappings and column headers, or null if not a header row
 */
export function detectTableHeaders(
    worksheet: XLSX.WorkSheet,
    row: number,
    dataStartRow: number
): { tableAssignments: Map<number, TableName>; columnHeaders: Map<number, string> } | null {
    if (!isMainTableRegion(row, dataStartRow)) {
        return null;
    }

    const tableAssignments = new Map<number, TableName>();
    const columnHeaders = new Map<number, string>();
    let foundHeader = false;

    for (let col = 0; col <= 12; col++) {
        const cell = worksheet[XLSX.utils.encode_cell({ r: row, c: col })];
        if (cell && cell.v && typeof cell.v === 'string') {
            const cellValue = String(cell.v).trim();

            // Check for column headers
            if (COLUMN_HEADERS.some(h => cellValue === h || cellValue.startsWith(h))) {
                columnHeaders.set(col, cellValue);
                foundHeader = true;
            }

            // Check for table headers
            const tableConfig = TABLE_HEADERS[cellValue];
            if (tableConfig) {
                // For headers that can be on either side (like Deductions), pick based on column position
                const config = tableConfig.length > 1
                    ? (col >= 5 ? tableConfig[1] : tableConfig[0])
                    : tableConfig[0];

                for (const c of config.columns) {
                    tableAssignments.set(c, config.table);
                }
                foundHeader = true;
            }
        }
    }

    return foundHeader ? { tableAssignments, columnHeaders } : null;
}

/**
 * Gets the table context for a specific cell
 * @param col - Column index (0-indexed)
 * @param columnTableMap - Map of column index to table name
 * @returns Table name or empty string if not in a table
 */
export function getTableForColumn(col: number, columnTableMap: Map<number, TableName>): TableName {
    return columnTableMap.get(col) || '';
}

/**
 * Finds the first column of a table that a given column belongs to
 * @param col - Current column index
 * @param columnTableMap - Map of column index to table name
 * @returns First column index of the table, or the current column if not in a table
 */
export function getFirstColumnOfTable(col: number, columnTableMap: Map<number, TableName>): number {
    const tableContext = columnTableMap.get(col);
    if (!tableContext) {
        return col;
    }

    let firstCol = col;
    for (let searchCol = col - 1; searchCol >= 0; searchCol--) {
        if (columnTableMap.get(searchCol) === tableContext) {
            firstCol = searchCol;
        } else {
            break;
        }
    }
    return firstCol;
}

/**
 * Builds table context by scanning through rows from dataStartRow
 * @param worksheet - XLSX worksheet
 * @param dataStartRow - Row where data starts
 * @param endRow - Last row to scan
 * @returns ExcelTableContext with accumulated table and header mappings
 */
export function buildTableContext(
    worksheet: XLSX.WorkSheet,
    dataStartRow: number,
    endRow: number
): ExcelTableContext {
    const columnTableMap = new Map<number, TableName>();
    const columnHeaderMap = new Map<number, string>();

    for (let row = dataStartRow; row <= endRow; row++) {
        const result = detectTableHeaders(worksheet, row, dataStartRow);
        if (result) {
            // Merge new assignments into persistent maps
            for (const [col, table] of result.tableAssignments) {
                columnTableMap.set(col, table);
            }
            for (const [col, header] of result.columnHeaders) {
                columnHeaderMap.set(col, header);
            }
        }
    }

    return { columnTableMap, columnHeaderMap };
}

/**
 * Checks if a cell value is a field label (not a data value)
 * @param value - Cell value to check
 * @returns true if this looks like a field label
 */
export function isFieldLabel(value: string): boolean {
    if (!value) return false;

    // Exclude numeric formats (currency, percentages, formatted numbers)
    if (value.match(/^[\d,.$%-]+$/)) return false;

    // Exclude dates in numeric format (MM/DD/YYYY or similar)
    if (value.match(/^\d+\/\d+\/\d+$/)) return false;

    // Exclude dates in text format (e.g., "March 21, 2025")
    if (value.match(/^(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2},?\s+\d{4}$/i)) return false;

    // Exclude masked account numbers (asterisks followed by digits)
    if (value.match(/^\*+\s*\d+$/)) return false;

    // Everything else that contains some text is likely a field label
    return true;
}

/**
 * Finds the row label for a cell within a table
 * Searches from the first column of the table toward the current column
 * @param worksheet - XLSX worksheet
 * @param row - Row number (0-indexed)
 * @param col - Column number (0-indexed)
 * @param columnTableMap - Map of column index to table name
 * @returns The row label, or undefined if not found
 */
export function getRowLabelForCell(
    worksheet: XLSX.WorkSheet,
    row: number,
    col: number,
    columnTableMap: Map<number, TableName>
): string | undefined {
    const tableContext = columnTableMap.get(col);

    if (tableContext) {
        // Find first column of this table
        const firstCol = getFirstColumnOfTable(col, columnTableMap);

        // Search from first column toward current column for first text label
        for (let searchCol = firstCol; searchCol < col; searchCol++) {
            const cell = worksheet[XLSX.utils.encode_cell({ r: row, c: searchCol })];
            if (cell && cell.v && typeof cell.v === 'string') {
                const value = String(cell.v).trim();
                if (isFieldLabel(value)) {
                    return value;
                }
            }
        }
    }

    // Not in a table - search leftward from current column
    for (let searchCol = col - 1; searchCol >= 0; searchCol--) {
        const cell = worksheet[XLSX.utils.encode_cell({ r: row, c: searchCol })];
        if (cell && cell.v && typeof cell.v === 'string') {
            const value = String(cell.v).trim();
            if (isFieldLabel(value)) {
                return value;
            }
        }
    }

    return undefined;
}

/**
 * Checks if two field labels match, allowing prefix matching for multi-line labels
 * e.g., "BANK OF" matches "BANK OF AMERICA, N.A."
 * @param label1 - First label
 * @param label2 - Second label
 * @returns true if labels match (exact or prefix)
 */
export function fieldLabelsMatch(label1: string, label2: string): boolean {
    if (!label1 || !label2) return false;

    const l1 = label1.trim().toLowerCase();
    const l2 = label2.trim().toLowerCase();

    return l1 === l2 || l1.startsWith(l2) || l2.startsWith(l1);
}
