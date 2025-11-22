/**
 * Extracts the metadata section (Earnings Statement header with employee/company info and label-value pairs).
 * This section appears below the "Non Negotiable" marker and above the first data table.
 * It has no horizontal rule lines, only label-value pairs identified by font differences.
 * @param items - PDF text items
 * @returns Formatted metadata string
 */
export function extractMetadataSection(items: any[]): string {
    // Find "Non Negotiable" marker - content starts below this
    const marker = items.find(it => /non negotiable.*this is not a check/i.test(it.str));
    if (!marker) return '';

    const contentStartY = marker.y - 5;

    // Find "Earnings Statement" or first table header to determine end of metadata section
    const earningsStatementItem = items.find(it =>
        it.y < contentStartY && /earnings statement/i.test(it.str)
    );
    if (!earningsStatementItem) return '';

    // Metadata ends where the first data table begins (look for "Earnings" table header with rules)
    // Typically around y=447-450, so metadata is in range ~450 < y < 513
    const metadataItems = items.filter(it =>
        it.y < contentStartY && it.y > 445
    ).sort((a, b) => b.y - a.y || a.x - b.x);

    if (!metadataItems.length) return '';

    // Extract company name (bold, highest Y in section after marker)
    const companyItem = metadataItems.find(it =>
        it.fontName?.includes('f3') && /gofundme/i.test(it.str)
    );

    // Extract employee name and "Earnings Statement" (both on same Y level, bold)
    const employeeItem = metadataItems.find(it =>
        it.fontName?.includes('f3') && it.x < 200 && it.str.trim() && it.str !== companyItem?.str &&
        !/earnings statement/i.test(it.str)
    );

    // Group remaining items by Y coordinate to form rows
    const yTol = 3;
    const rowsMap = new Map<number, any[]>();

    for (const it of metadataItems) {
        // Skip company name, employee name, earnings statement, and non-negotiable marker
        if (it === companyItem || it === employeeItem || it === earningsStatementItem || it === marker) {
            continue;
        }

        // Find or create row
        const foundY = Array.from(rowsMap.keys()).find(y => Math.abs(y - it.y) <= yTol);
        const rowY = foundY !== undefined ? foundY : it.y;

        if (!rowsMap.has(rowY)) {
            rowsMap.set(rowY, []);
        }
        rowsMap.get(rowY)!.push(it);
    }

    // Convert to array and sort by Y descending
    const rows = Array.from(rowsMap.entries())
        .map(([y, items]) => ({ y, items: items.sort((a, b) => a.x - b.x) }))
        .sort((a, b) => b.y - a.y);

    // Parse label-value pairs
    // Labels are typically regular font (f1), values are typically bold (f3)
    // But some files may have different patterns, so we also look for:
    // - Label followed by value within reasonable X distance (label ends with ':')
    // - Any two adjacent items where the first looks like a label
    const pairs: Array<{ label: string; value: string }> = [];

    for (const row of rows) {
        const rowItems = row.items;

        // Group consecutive items into label-value pairs
        for (let i = 0; i < rowItems.length; i++) {
            const curr = rowItems[i];

            // Skip empty strings and spaces - they're not meaningful labels
            if (!curr.str.trim()) {
                continue;
            }

            // Check if current is a label (regular font preferred, but accept others)
            const isLabel = curr.fontName?.includes('f1') || curr.str.trim().endsWith(':');
            if (!isLabel) {
                continue;
            }

            // Look for the next non-space, non-empty item which should be the value
            let valueItem = null;
            for (let j = i + 1; j < rowItems.length; j++) {
                if (rowItems[j].str.trim()) {
                    valueItem = rowItems[j];
                    break;
                }
            }

            // Accept value if it exists and is either:
            // - In bold font (f3) - the typical pattern
            // - Within reasonable X distance from label (< 150 pixels)
            // - Not a label itself (doesn't end with ':')
            if (valueItem) {
                const isTypicalBoldValue = valueItem.fontName?.includes('f3');
                const isCloseEnough = Math.abs(valueItem.x - curr.x) < 150;
                const isNotLabel = !valueItem.str.trim().endsWith(':');

                if ((isTypicalBoldValue || (isCloseEnough && isNotLabel)) && valueItem.str.trim()) {
                    pairs.push({ label: curr.str.replace(/:$/, ''), value: valueItem.str });
                }
            }
        }
    }

    // Build output string
    const lines: string[] = [];

    if (companyItem) lines.push(companyItem.str);
    if (employeeItem) lines.push(employeeItem.str);
    lines.push('Earnings Statement');
    lines.push('==================');

    // Add all label-value pairs
    for (const { label, value } of pairs) {
        lines.push(`${label} | ${value}`);
    }

    lines.push('------------------');

    return lines.join('\n');
}

/**
 * Extracts the Time Off table with multi-line headers and no summary/footer.
 * Handles headers:
 *   Time Off | Available to Use | Plan Year Used
 * where the last two headers may be split across two lines.
 * @param items - PDF text items
 * @param rules - Detected horizontal rules
 * @returns Parsed table rows as array of objects
 */
export function extractTimeOffTable(items: any[], rules: any[]): Array<{ [key: string]: string }> {
    // Step 1: Find header rows (look for 'Time Off' and the two-part headers)
    // Allow for line breaks in headers: e.g., 'Available\n to Use', 'Plan Year\n Used'
    const headerCandidates = items.filter(it =>
        /time|off|available|plan|year|use/i.test(it.str)
    );
    if (!headerCandidates.length) return [];

    // Group header candidates by Y (row) - allowing larger tolerance for multi-line headers
    const yTol = 10; // Increased tolerance to capture headers split across lines
    const headerBands: { y: number, items: any[] }[] = [];
    for (const it of headerCandidates) {
        let band = headerBands.find(b => Math.abs(b.y - it.y) <= yTol);
        if (!band) {
            band = { y: it.y, items: [] };
            headerBands.push(band);
        }
        band.items.push(it);
    }

    // Find the band(s) containing all the header text components
    let headerRows: { y: number, items: any[] }[] = [];
    for (const band of headerBands) {
        const allText = band.items.map(it => it.str).join(' ').toLowerCase();
        // Check for key components: "time off", "available", "to use", "plan year", "used"
        if (allText.includes('time') && allText.includes('off') &&
            allText.includes('available') && allText.includes('plan') && allText.includes('year')) {
            headerRows = [band];
            break;
        }
    }
    if (!headerRows.length) return [];

    // Step 2: Determine column X positions from header items
    // Headers span two lines:
    //   Line 1 (higher Y): "Available", "Plan Year"
    //   Line 2 (lower Y): "Time Off", "to Use", "Used"
    // We need to match them by X proximity to form complete column headers
    const allHeaderItems = headerRows.flatMap(b => b.items);
    const colLabels = ['Time Off', 'Available to Use', 'Plan Year Used'];

    // Find each header component
    const timeOffItem = allHeaderItems.find(it => /^time off$/i.test(it.str.trim()));
    const availableItem = allHeaderItems.find(it => /^available$/i.test(it.str.trim()));
    const toUseItem = allHeaderItems.find(it => /^to use$/i.test(it.str.trim()));
    const planYearItem = allHeaderItems.find(it => /^plan year$/i.test(it.str.trim()));
    const usedItem = allHeaderItems.find(it => /^used$/i.test(it.str.trim()));

    if (!timeOffItem || !availableItem || !toUseItem || !planYearItem || !usedItem) return [];

    /**
     * TIME OFF TABLE COLUMN ALIGNMENT
     * ================================
     * 
     * The Time Off table has a unique two-line header structure:
     * 
     * Top line (y=368.93):    "Available"    "Plan Year"
     * Bottom line (y=360.07): "Time Off"  "to Use"  "Used"
     * 
     * Key Insight: Data values align with the BOTTOM line of the header, not the top.
     * 
     * Example alignment:
     * - "8.00" at x=378.58 aligns with "to Use" at x=371.45 → "Available to Use" column
     * - "0.00" at x=417.53 aligns with "Used" at x=414.58 → "Plan Year Used" column
     * 
     * Using the top-line X positions ("Available"=360.07, "Plan Year"=395.06) would
     * create incorrect boundaries, causing "8.00" to fall into "Plan Year Used" instead
     * of "Available to Use" (boundary would be at 377.565, but data is at 378.58).
     * 
     * Solution: Use the bottom-line X positions for column boundaries, which better
     * represent where the actual data appears in the table.
     */
    const labelToX = new Map<string, number>();

    // Column 1: "Time Off" (single line at bottom Y)
    labelToX.set('Time Off', timeOffItem.x);

    // Column 2: "Available to Use" - use the X of the bottom line ("to Use")
    // Data in this column aligns with the bottom header text, not the top
    labelToX.set('Available to Use', toUseItem.x);

    // Column 3: "Plan Year Used" - use the X of the bottom line ("Used")
    // Data in this column aligns with the bottom header text, not the top
    labelToX.set('Plan Year Used', usedItem.x);

    const colOrder = colLabels;
    const colX = colOrder.map(l => labelToX.get(l)!);    // Step 3: Determine table boundaries
    // Use the minimum header Y (bottom of the two-line header) as the top boundary
    const headerY = Math.min(...headerRows.flatMap(b => b.items.map(it => it.y)));
    const tableX1 = Math.min(...colX) - 5;
    const tableX2 = Math.max(...colX) + 150; // generous right bound
    const tableTopY = headerY - 5; // Start just below the header

    // Step 4: Parse body rows below the header rule, stopping at whitespace or unrelated content
    // Group items by Y (row), only within X bounds and below header
    const candidateBodyItems = items.filter(it =>
        it.x >= tableX1 && it.x <= tableX2 && it.y < tableTopY && it.y > tableTopY - 200
    );

    // Filter out invisible text: items that have another item at nearly the same X but slightly lower Y (~0.1-0.2 units)
    // This removes hidden accessibility text that shouldn't appear in the output
    // Pattern: invisible "Time Off" at Y=333.36 with visible "Jury Duty" at Y=333.216 (same X)
    const bodyItems = candidateBodyItems.filter(it => {
        // Check if there's another item at the same X (within 0.5px) but slightly lower Y (0.1-0.2 units)
        // The visible item is lower, so we filter the higher one (invisible shadow)
        const hasShadow = candidateBodyItems.some(other =>
            other !== it &&
            Math.abs(other.x - it.x) < 0.5 &&
            other.y < it.y &&
            (it.y - other.y) >= 0.1 &&
            (it.y - other.y) <= 0.2
        );
        // no debug logging in normal flow
        return !hasShadow; // Keep items that don't have shadows
    });

    // Group by Y
    const groupByY = (arr: any[], yTol = 3) => {
        const sorted = [...arr].sort((a, b) => b.y - a.y || a.x - b.x);
        const rows: { y: number, items: any[] }[] = [];
        for (const it of sorted) {
            const last = rows[rows.length - 1];
            if (last && Math.abs(last.y - it.y) <= yTol) {
                last.items.push(it);
            } else {
                rows.push({ y: it.y, items: [it] });
            }
        }
        for (const r of rows) r.items.sort((a, b) => a.x - b.x);
        return rows;
    };
    const bodyRows = groupByY(bodyItems, 3);

    // Calculate column boundaries (midpoints between column X positions)
    // Items left of the midpoint belong to the left column, right of midpoint belong to right column
    const colBoundaries: number[] = [];
    for (let i = 0; i < colX.length - 1; i++) {
        colBoundaries.push((colX[i] + colX[i + 1]) / 2);
    }

    // Stop at first row with too few columns or excessive whitespace (likely end of table)
    const parsedRows: Array<{ [key: string]: string }> = [];
    for (const row of bodyRows) {
        // Ignore rows with no text or only one column
        if (row.items.length < 2) break;

        // Map items to columns using boundaries instead of closest distance
        const cells = new Array(colOrder.length).fill('');
        for (const it of row.items) {
            const t = it.str.trim();
            if (!t) continue; // skip empty/invisible fragments to avoid trailing spaces

            // Determine column by checking which boundary range the item falls into
            let bestIdx = 0;
            for (let i = 0; i < colBoundaries.length; i++) {
                if (it.x >= colBoundaries[i]) {
                    bestIdx = i + 1;
                } else {
                    break;
                }
            }
            cells[bestIdx] = cells[bestIdx] ? `${cells[bestIdx]} ${t}` : t;
        }
        // If most cells are empty, treat as end of table
        const nonEmpty = cells.filter(Boolean).length;
        if (nonEmpty < 2) break;
        const rowObj: { [key: string]: string } = {};
        colOrder.forEach((col, i) => rowObj[col] = cells[i]);
        parsedRows.push(rowObj);
    }
    return parsedRows;
}
import { readFile } from 'fs/promises';
import { dirname, join } from 'path';


// We'll check operator codes directly from the list
// Common PDF path construction operators we care about:
// moveTo, lineTo, rectangle, stroke, fill
// The actual numeric values vary, so we detect patterns instead

/**
 * Loads and extracts text content from a PDF file
 * @param filePath - Absolute path to the PDF file
 * @returns Extracted text content from the PDF
 */
export async function loadPdfContent(filePath: string, opts?: { horizontalLines?: boolean; rawText?: boolean; verbose?: boolean; padColumns?: boolean; tableContentBoundaryTolerance?: number }): Promise<string> {
    try {
        const dataBuffer = await readFile(filePath);

        // Some debug environments accidentally pull a browser build of pdfjs-dist,
        // which expects DOMMatrix. Provide a minimal stub to avoid ReferenceError.
        if (typeof (globalThis as any).DOMMatrix === 'undefined') {
            (globalThis as any).DOMMatrix = class {
                constructor(..._args: any[]) { }
            };
        }

        // Load pdf-parse via CommonJS require to prefer its Node path.
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const pdfCjs: any = require('pdf-parse');
        // Proactively set standardFontDataUrl on both possible pdfjs-dist entry points
        try {
            const standardFontDataUrl = resolveStandardFontDataUrl();
            try {
                const pdfjsLegacy = require('pdfjs-dist/legacy/build/pdf.js');
                if (pdfjsLegacy?.GlobalWorkerOptions) {
                    pdfjsLegacy.GlobalWorkerOptions.standardFontDataUrl = standardFontDataUrl;
                }
            } catch { }
        } catch { }
        const pdfParse = pdfCjs.PDFParse || pdfCjs.default || pdfCjs;

        // Extract text using selected strategy (focus on Earnings for now)
        let text: string;
        if (opts?.rawText) {
            text = await extractTextRaw(dataBuffer, pdfParse);
        } else if (opts?.horizontalLines) {
            text = await extractTextWithHorizontalLineMarkers(dataBuffer, pdfParse);
        } else {
            text = await extractTextWithoutHorizontalLines(dataBuffer, pdfParse, opts?.verbose, opts?.tableContentBoundaryTolerance, opts?.padColumns);
        }

        if (opts?.verbose) {
            console.log('--- PDF Text Content Start ---');
            console.log(text);
            console.log('--- PDF Text Content End ---');
        }
        return text;
    } catch (error) {
        throw new Error(`Failed to load PDF content: ${error instanceof Error ? error.message : String(error)}`);
    }
}
// Fresh focused Earnings-only extractor (top-level)
async function extractTextWithoutHorizontalLines(dataBuffer: Buffer, pdfParse: any, verbose?: boolean, tableContentBoundaryTolerance: number = 5, padColumns: boolean = false): Promise<string> {
    return suppressPdfJsWarnings(async () => {
        const ParserCtor = (pdfParse && (pdfParse.PDFParse || pdfParse.default)) || pdfParse;
        const standardFontDataUrl = resolveStandardFontDataUrl();
        const parser = new ParserCtor(new Uint8Array(dataBuffer), { standardFontDataUrl });
        const doc = await (parser as any).load();

        type Item = { x: number; y: number; str: string; fontName?: string };
        type Rule = { y: number; x1: number; x2: number };
        type Row = { y: number; items: Item[] };

        const pages: Array<{ items: Item[]; rules: Rule[] }> = [];
        const numPages = doc.numPages;
        for (let pageNum = 1; pageNum <= numPages; pageNum++) {
            const page = await doc.getPage(pageNum);
            const [textContent, operatorList] = await Promise.all([
                page.getTextContent(),
                page.getOperatorList(),
            ]);
            const rules = detectHorizontalRulesWithRanges(operatorList);
            if (verbose) {
                console.log(`DEBUG: Page ${pageNum} has ${rules.length} horizontal rules`);
                rules.forEach((r, i) => console.log(`  Rule ${i}: y=${r.y.toFixed(2)}, x1=${r.x1.toFixed(2)}, x2=${r.x2.toFixed(2)}, width=${(r.x2 - r.x1).toFixed(2)}`));
            }
            const items: Item[] = (textContent.items || [])
                .filter((i: any) => i && typeof i.str === 'string' && i.str.trim().length > 0)
                .map((i: any) => ({
                    x: i.transform?.[4] ?? 0,
                    y: i.transform?.[5] ?? 0,
                    str: String(i.str),
                    fontName: i.fontName
                }));

            // Find "Non Negotiable" marker to filter out header content
            const nonNegMarker = items.find(it => it.str.toLowerCase().includes('non negotiable'));
            const contentStartY = nonNegMarker ? nonNegMarker.y - 10 : 0;
            if (nonNegMarker && verbose) {
                console.log(`DEBUG: Found "Non Negotiable" marker at y=${nonNegMarker.y.toFixed(2)}, filtering items above y=${contentStartY.toFixed(2)}`);
            }

            // Filter out items above the marker (header content we don't want)
            const filteredItems = nonNegMarker ? items.filter(it => it.y < contentStartY) : items;
            pages.push({ items: filteredItems, rules });
            page.cleanup();
        }
        await parser.destroy?.();

        // Delegate to shared table formatting function
        const output = formatPagesWithTables(pages, verbose, tableContentBoundaryTolerance);
        return padColumns ? padTableColumns(output) : output;
    });
}

/**
 * Shared table formatting logic that works on structured page data
 * This allows both live PDF parsing and raw_pdf JSON fixtures to use the same logic
 */
function formatPagesWithTables(pages: Array<{ items: Array<{ x: number; y: number; str: string; fontName?: string }>; rules: Array<{ y: number; x1: number; x2: number }> }>, verbose?: boolean, tableContentBoundaryTolerance: number = 5): string {
    type Item = { x: number; y: number; str: string; fontName?: string };
    type Rule = { y: number; x1: number; x2: number };
    type Row = { y: number; items: Item[] };

    const joiner = ' | ';
    const out: string[] = [];
    const numRe = /^-?\$?[\d,]+(?:\.\d+)?$/;

    const groupByY = (items: Item[], yTol = 3): Row[] => {
        const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
        const rows: Row[] = [];
        for (const it of sorted) {
            const last = rows[rows.length - 1];
            if (last && Math.abs(last.y - it.y) <= yTol) {
                last.items.push(it);
            } else {
                rows.push({ y: it.y, items: [it] });
            }
        }
        for (const r of rows) r.items.sort((a, b) => a.x - b.x);
        return rows;
    };

    /**
     * Discovers all tables on a page by finding bold text rows with underlines
     * Uses table width consistency and vertical spacing to filter false positives
     * Returns array of table definitions with their column labels
     */
    const discoverTables = (items: Item[], rules: Rule[]): Array<{ labels: string[]; firstCol: string; minLabels: number; x1: number; x2: number }> => {
        const rows = groupByY(items, 4);
        const discoveredTables: Array<{ labels: string[]; firstCol: string; minLabels: number; x1: number; x2: number }> = [];
        const usedYPositions = new Set<number>();

        // Find all bold text rows with underlines below them
        for (let i = 0; i < rows.length; i++) {
            const row = rows[i];

            // Skip if we've already processed a header near this Y
            if (Array.from(usedYPositions).some(y => Math.abs(y - row.y) < 20)) {
                if (verbose) {
                    const knownKeywords = ['Earnings', 'Deductions', 'Taxes', 'Direct Deposits'];
                    if (row.items.some(it => knownKeywords.includes(it.str.trim()))) {
                        const nearY = Array.from(usedYPositions).find(y => Math.abs(y - row.y) < 20);
                        console.log(`DEBUG: Skipping row at y=${row.y.toFixed(2)} - too close to already processed Y=${nearY?.toFixed(2)}`);
                    }
                }
                continue;
            }

            // Extract X range of this potential header row
            const rowXs = row.items.map(it => it.x);
            const rowMinX = Math.min(...rowXs);
            const rowMaxX = Math.max(...rowXs);
            const rowWidth = rowMaxX - rowMinX;

            // Check for underline rules at/near this Y that overlap with the row's X range
            const nearbyRules = rules.filter(r =>
                r.y <= row.y && r.y >= row.y - 15 &&
                Math.min(r.x2, rowMaxX + 10) - Math.max(r.x1, rowMinX - 10) > 0
            );

            // Need at least 2 underline segments for a multi-column table header
            if (nearbyRules.length < 2) {
                if (verbose) {
                    const knownKeywords = ['Earnings', 'Deductions', 'Taxes', 'Direct Deposits'];
                    if (row.items.some(it => knownKeywords.includes(it.str.trim()))) {
                        console.log(`DEBUG: Skipping potential table at y=${row.y.toFixed(2)} - only ${nearbyRules.length} underline rules (need 2+)`);
                    }
                }
                continue;
            }

            // Group underline rules into table candidates
            // Key insight: Use known table keywords to split side-by-side tables
            // Known table first columns: Earnings, Deductions, Taxes, Direct Deposits
            const sortedRules = [...nearbyRules].sort((a, b) => a.x1 - b.x1);
            const sortedItems = [...row.items].filter(it => it.str.trim()).sort((a, b) => a.x - b.x);

            // Identify table start positions by looking for known table names
            const tableKeywords = ['Earnings', 'Deductions', 'Taxes', 'Direct Deposits'];
            const tableStarts: Array<{ x: number; keyword: string }> = [];

            for (const item of sortedItems) {
                if (tableKeywords.includes(item.str.trim())) {
                    tableStarts.push({ x: item.x, keyword: item.str.trim() });
                }
            }



            // If we found multiple table keywords, split rules by their X positions
            const tableGroups: Rule[][] = [];

            if (tableStarts.length > 1) {
                // Multiple tables on this row - split rules by table boundaries
                for (let i = 0; i < tableStarts.length; i++) {
                    const startX = tableStarts[i].x;
                    const endX = tableStarts[i + 1]?.x ?? 999999;

                    // Get rules between this table start and the next
                    const tableRules = sortedRules.filter(r =>
                        r.x1 >= startX - 10 && r.x1 < endX - 10
                    );



                    if (tableRules.length >= 2) {
                        tableGroups.push(tableRules);
                    }
                }
            } else if (tableStarts.length === 1) {
                // Single table keyword found - filter rules to match its X position
                const startX = tableStarts[0].x;
                const tableRules = sortedRules.filter(r =>
                    r.x1 >= startX - 50 && r.x2 <= startX + 300  // Within reasonable range of keyword
                );



                if (tableRules.length >= 2) {
                    tableGroups.push(tableRules);
                } else if (sortedRules.length >= 2) {
                    // Fallback: use all rules if filtering didn't work
                    tableGroups.push(sortedRules);
                }
            } else {
                // No table keywords found - use all rules
                if (sortedRules.length >= 2) {
                    tableGroups.push(sortedRules);
                }
            }

            // For each table group, try to find a set of text items that belong to it
            // This handles side-by-side tables where one row has multiple table headers
            const candidateTables: Array<{ labels: string[]; segment: Rule }> = [];

            for (const group of tableGroups) {
                const groupX1 = Math.min(...group.map(r => r.x1));
                const groupX2 = Math.max(...group.map(r => r.x2));

                // Find the exact Y position where underlines are (more precise than grouped row.y)
                const ruleY = group[0].y;

                // Find text items at this EXACT Y (within 0.5px tolerance) and within X range
                // This prevents mixing items from nearby but distinct Y positions
                const candidateItems = row.items.filter(it => it.str.trim().length > 0 &&
                    Math.abs(it.y - ruleY) < 0.5 &&
                    it.x >= groupX1 - 5 && it.x <= groupX2 + 5);

                const groupLabels = candidateItems
                    .sort((a, b) => a.x - b.x)
                    .map(it => it.str.trim());

                // Need at least 2 labels for a valid table
                if (groupLabels.length >= 2) {
                    candidateTables.push({
                        labels: groupLabels,
                        segment: { y: ruleY, x1: groupX1, x2: groupX2 }
                    });
                }
            }

            // Process each candidate table from this row
            if (candidateTables.length === 0) {
                if (verbose) {
                    const knownKeywords = ['Earnings', 'Deductions', 'Taxes', 'Direct Deposits'];
                    if (row.items.some(it => knownKeywords.includes(it.str.trim()))) {
                        console.log(`DEBUG: No candidate tables found for row at y=${row.y.toFixed(2)} with keywords: ${row.items.filter(it => knownKeywords.includes(it.str.trim())).map(it => it.str).join(', ')}`);
                    }
                }
                continue;
            }

            // Process all candidate tables from this Y position
            for (const candidate of candidateTables) {
                const tableSegment = candidate.segment;
                const labels = candidate.labels;
                const tableX1 = tableSegment.x1;
                const tableX2 = tableSegment.x2;
                const tableWidth = tableX2 - tableX1;

                // Verify this looks like a table by checking for content below within the X range
                // Look for rows in the next 30-50 units below (skip immediate neighbors, look for body content)
                const bodyRows = rows.filter(r =>
                    r.y < row.y - 10 && r.y > row.y - 50 &&
                    r.items.some(it => it.x >= tableX1 - 5 && it.x <= tableX2 + 5)
                );

                // Need at least 1 body row to be a valid table
                if (bodyRows.length < 1) {
                    continue;
                }

                // Check vertical spacing: space above header should be >= space between header and first body row
                const nextRow = rows.find((r, idx) => idx > i && r.y < row.y);
                const prevRow = rows.find((r, idx) => idx < i && r.y > row.y);
                const spaceBelow = nextRow ? row.y - nextRow.y : 0;
                const spaceAbove = prevRow ? prevRow.y - row.y : 999;

                // Tables have more space above them than between internal rows
                // Skip if space below is much larger than space above (indicates we're in the middle of a table)
                if (spaceBelow > spaceAbove * 1.5) {
                    if (verbose && labels.some(l => ['Earnings', 'Deductions', 'Taxes', 'Direct Deposits'].includes(l))) {
                        console.log(`DEBUG: Skipping table at y=${row.y.toFixed(2)} - vertical spacing check failed (spaceBelow=${spaceBelow.toFixed(2)} > spaceAbove=${spaceAbove.toFixed(2)} * 1.5)`);
                    }
                    continue;
                }                // Filter out rows that are mostly numeric (likely data rows, not headers)
                const numericCount = labels.filter(l => numRe.test(l)).length;
                if (numericCount > labels.length * 0.3) continue;  // Max 30% numeric for headers

                // First column should not be a number (headers start with descriptive text)
                if (numRe.test(labels[0])) continue;

                // Require at least one known table keyword or common column header
                const commonHeaders = ['Earnings', 'Deductions', 'Taxes', 'Direct Deposits',
                    'Rate', 'Hours', 'Amount', 'YTD', 'Type', 'Account'];
                const hasKnownHeader = labels.some(l => commonHeaders.includes(l));
                if (!hasKnownHeader) continue;

                if (verbose) {
                    console.log(`DEBUG: Discovered table header at y=${row.y.toFixed(2)}, width=${tableWidth.toFixed(0)}, X=[${tableX1.toFixed(0)}-${tableX2.toFixed(0)}]: ${labels.join(', ')}`);
                }

                discoveredTables.push({
                    labels,
                    firstCol: labels[0],
                    minLabels: Math.max(2, Math.floor(labels.length * 0.5)),
                    x1: tableX1,
                    x2: tableX2
                });

                // Mark this Y as used only if we successfully discovered a table
                usedYPositions.add(row.y);
            }
        }

        return discoveredTables;
    }; const findTableOnPage = (items: Item[], rules: Rule[], tableLabels: string[], firstColName: string, minLabels = 3, xRange?: { x1: number; x2: number }, boundaryTolerance: number = 5) => {
        const rows = groupByY(items, 4);
        const findHeader = () => {
            for (let i = 0; i < rows.length; i++) {
                const band: Row[] = [];
                const y0 = rows[i].y;
                for (let j = i; j < rows.length; j++) {
                    if (Math.abs(rows[j].y - y0) > 16) break;
                    band.push(rows[j]);
                }
                // Gather all header label candidates in this band (can appear multiple times across side-by-side tables)
                const labelCandidates = new Map<string, Item[]>();
                for (const r of band) {
                    for (const it of r.items) {
                        const t = it.str.trim();
                        const m = tableLabels.find((l: string) => t.toLowerCase() === l.toLowerCase());
                        if (m) {
                            // Constrain header candidates to discovered X-range when available
                            if (xRange && (it.x < xRange.x1 - 2 || it.x > xRange.x2 + 2)) continue;
                            const arr = labelCandidates.get(m) || [];
                            arr.push(it);
                            labelCandidates.set(m, arr);
                        }
                    }
                }
                // Require at least the first column label to be present
                if ((labelCandidates.get(firstColName)?.length || 0) > 0) {
                    // Choose the first column anchor (prefer the highest Y value = topmost in PDF coords)
                    const firstOptions = (labelCandidates.get(firstColName) || []).sort((a, b) => b.y - a.y);
                    const firstAnchor = firstOptions[0]!;
                    const headerTopY = firstAnchor.y; // Use the actual header row Y, not the max of the band
                    // Select one candidate per remaining label: same header row (within 2px Y) and to the right of first column X
                    const labelToX = new Map<string, number>();
                    labelToX.set(firstColName, firstAnchor.x);
                    for (const lab of tableLabels) {
                        if (lab === firstColName) continue;
                        const options = (labelCandidates.get(lab) || [])
                            .filter(it => Math.abs(it.y - firstAnchor.y) <= 2 && it.x > firstAnchor.x - 1)
                            .filter(it => !xRange || (it.x >= xRange.x1 - 2 && it.x <= xRange.x2 + 2))
                            .sort((a, b) => a.x - b.x);
                        if (options.length > 0) {
                            labelToX.set(lab, options[0]!.x);
                        }
                    }
                    // If we didn't get enough labels, skip this band
                    if (labelToX.size < Math.min(minLabels, tableLabels.length)) continue;
                    // Define X bounds from the selected label positions
                    const xs = Array.from(labelToX.values());
                    const minX = Math.min(...xs);
                    const maxX = Math.max(...xs);
                    if (verbose) {
                        console.log(`DEBUG: ${firstColName} header at Y=${headerTopY.toFixed(2)}, X range=[${minX.toFixed(2)}, ${maxX.toFixed(2)}]`);
                    }
                    // Find underline rules below header Y (within 15px below to handle spacing variations)
                    // AND that overlap with the header label X range (to exclude rules from other tables)
                    const underlineNearHeader = rules
                        .filter(r =>
                            r.y <= headerTopY &&
                            r.y >= headerTopY - 15 &&
                            Math.min(r.x2, maxX + 10) - Math.max(r.x1, minX - 10) > 0  // Rule overlaps with header X range
                        )
                        .filter(r => !xRange || (Math.min(r.x2, xRange.x2) - Math.max(r.x1, xRange.x1)) > 0)
                        .sort((a, b) => b.y - a.y);
                    // Group rules by Y (within 1px) to find candidate header lines at that Y
                    const rulesByY = new Map<number, Rule[]>();
                    for (const rule of underlineNearHeader) {
                        let foundY = undefined as number | undefined;
                        for (const yKey of rulesByY.keys()) {
                            if (Math.abs(yKey - rule.y) <= 1) { foundY = yKey; break; }
                        }
                        const key = foundY ?? rule.y;
                        const list = rulesByY.get(key) || [];
                        list.push(rule);
                        rulesByY.set(key, list);
                    }
                    // Choose the Y with the most total width as the header underline row
                    let bestY = 0; let bestRules: Rule[] = [];
                    for (const [y, list] of rulesByY.entries()) {
                        const totalWidth = list.reduce((s, r) => s + (r.x2 - r.x1), 0);
                        const bestTotal = bestRules.reduce((s, r) => s + (r.x2 - r.x1), 0);
                        if (!bestRules.length || totalWidth > bestTotal) { bestY = y; bestRules = list; }
                    }
                    // Segment rules at bestY into contiguous X spans; pick the span that contains the header labels (minX..maxX)
                    bestRules.sort((a, b) => a.x1 - b.x1);
                    type Span = { x1: number; x2: number };
                    const spans: Span[] = [];
                    for (const r of bestRules) {
                        const last = spans[spans.length - 1];
                        if (last && r.x1 <= last.x2 + 8) {
                            // merge overlapping/adjacent segments
                            last.x2 = Math.max(last.x2, r.x2);
                        } else {
                            spans.push({ x1: r.x1, x2: r.x2 });
                        }
                    }
                    // Combine all spans that overlap the detected header labels range
                    const overlappingSpans = spans
                        .filter(sp => (Math.min(sp.x2, maxX + 5) - Math.max(sp.x1, minX - 5)) > 0)
                        .filter(sp => !xRange || (Math.min(sp.x2, xRange.x2) - Math.max(sp.x1, xRange.x1)) > 0);
                    let tableX1 = overlappingSpans.length ? Math.min(...overlappingSpans.map(s => s.x1)) : (minX - 8);
                    let tableX2 = overlappingSpans.length ? Math.max(...overlappingSpans.map(s => s.x2)) : (maxX + 8);
                    if (xRange) {
                        tableX1 = Math.max(tableX1, xRange.x1);
                        tableX2 = Math.min(tableX2, xRange.x2);
                    }
                    // Add configurable tolerance to the right boundary to capture data that extends slightly beyond the underline
                    // This handles cases where values in the rightmost column (e.g., YTD) start slightly to the right of the header
                    // due to font kerning differences, alignment variations, or PDF rendering precision
                    tableX2 += boundaryTolerance;
                    if (verbose) {
                        console.log(`DEBUG: Found ${bestRules.length} underline rules at y=${bestY.toFixed(2)}`);
                        bestRules.forEach((r, i) => console.log(`  Rule ${i}: x1=${r.x1.toFixed(2)}, x2=${r.x2.toFixed(2)}, width=${(r.x2 - r.x1).toFixed(2)}`));
                        console.log(`DEBUG: Table bounds (from header rule span): x1=${tableX1.toFixed(2)}, x2=${tableX2.toFixed(2)}, width=${(tableX2 - tableX1).toFixed(2)}`);
                    }
                    // Detect bold font from the actual header row (not the entire band)
                    // Use the font from the firstAnchor item (the first column label)
                    const boldFont = firstAnchor.fontName;
                    if (verbose) {
                        console.log(`DEBUG: Header bold font: ${boldFont}`);
                    }

                    // Find body end rule (footer/summary separator)
                    // Strategy: Merge adjacent rules at same Y, then find full-width rules (spanning >75% of table width)
                    // But first, check if there's another table header below us (which would be the natural boundary)
                    // IMPORTANT: Only match items that have underline rules below them (actual headers, not summary rows)
                    // AND that are in the same X range as the current table (vertically stacked, not side-by-side)
                    const nextTableHeader = items.find(it =>
                        it.y < bestY - 10 && // Below current table header
                        it.fontName === boldFont &&
                        ['Earnings', 'Deductions', 'Taxes', 'Direct Deposits', 'Time Off'].some(keyword =>
                            it.str.toLowerCase().includes(keyword.toLowerCase())
                        ) &&
                        it.str.toLowerCase() !== firstColName.toLowerCase() && // Not our own table name
                        // Only match if there are underline rules below this item (indicates a header, not a summary row)
                        rules.some(r => r.y <= it.y && r.y >= it.y - 15) &&
                        // Only match if the next table is in the same X range (vertically stacked, not side-by-side)
                        // Check if there's significant X overlap between current table and next table
                        it.x >= tableX1 - 50 && it.x <= tableX1 + 50
                    );
                    const maxSearchY = nextTableHeader ? nextTableHeader.y : 0; // Don't look for rules below the next table

                    // Merge rules at same Y (within 1px) and adjacent X (gap ≤ 8px)
                    const rulesbelowHeader = rules.filter(r => r.y < bestY - 10 && r.y > maxSearchY);
                    const footerRulesByY = new Map<number, Rule[]>();
                    for (const r of rulesbelowHeader) {
                        let foundY: number | undefined;
                        for (const yKey of footerRulesByY.keys()) {
                            if (Math.abs(yKey - r.y) <= 1) { foundY = yKey; break; }
                        }
                        const key = foundY ?? r.y;
                        const list = footerRulesByY.get(key) || [];
                        list.push(r);
                        footerRulesByY.set(key, list);
                    }
                    // For each Y, merge adjacent segments and check if merged span covers table width
                    const candidateEndRules: Rule[] = [];
                    for (const [y, rList] of footerRulesByY.entries()) {
                        // Sort by x1 and merge adjacent segments
                        const sorted = [...rList].sort((a, b) => a.x1 - b.x1);
                        const merged: Rule[] = [];
                        for (const r of sorted) {
                            const last = merged[merged.length - 1];
                            if (last && r.x1 <= last.x2 + 8) {
                                last.x2 = Math.max(last.x2, r.x2);
                            } else {
                                merged.push({ y: r.y, x1: r.x1, x2: r.x2 });
                            }
                        }
                        // Check if any merged segment covers >75% of table width
                        for (const m of merged) {
                            const overlap = Math.min(m.x2, tableX2) - Math.max(m.x1, tableX1);
                            const tableWidth = tableX2 - tableX1;
                            const ruleWidth = m.x2 - m.x1;
                            const coverage = overlap / tableWidth;
                            const ruleCoverage = overlap / ruleWidth;
                            if (coverage > 0.75 && ruleCoverage > 0.75) {
                                candidateEndRules.push(m);
                                break;  // Only add one merged rule per Y
                            }
                        }
                    }
                    candidateEndRules.sort((a, b) => b.y - a.y);  // Sort descending (topmost first)

                    /**
                     * TABLE BOUNDARY DETECTION (Lower Bound)
                     * =====================================
                     * 
                     * Strategy: Detect the point where a gap of at least one row-height exists between tables.
                     * This is the PRIMARY method for determining table boundaries and supersedes older approaches
                     * that relied on finding specific footer rules or summary rows.
                     * 
                     * Key Principles:
                     * 1. The lower boundary is determined by detecting a vertical gap >= 1.2x the median row height
                     * 2. Summary rows are often present but NOT required
                     * 3. Footer horizontal rules are often present but NOT required
                     * 4. This approach naturally separates vertically-stacked tables (e.g., Direct Deposits above Time Off)
                     * 
                     * Algorithm:
                     * - Calculate median row height within the table's X range
                     * - Scan downward from the header, grouping text items into rows
                     * - Find the first gap between consecutive rows that exceeds 1.2x median row height
                     * - Set the lower boundary to just below the last row before the gap
                     * 
                     * Fallback: If no significant gap is found:
                     * - Use the next table header position if one is detected below
                     * - Otherwise, include all visible rows within reasonable range
                     * 
                     * PDF Coordinate System: Bottom-up (higher Y = higher on page)
                     * Body items satisfy: bodyBottomY < item.y < bodyTopY
                     */
                    const bodyTopY = bestY - 2; // just below header underline
                    let bodyBottomY = 0;

                    // Calculate typical row height from items in this table's X range
                    // Group items by Y and calculate the median gap between consecutive rows
                    const tableItems = items.filter(it =>
                        it.x >= tableX1 - 2 && it.x <= tableX2 + 2 &&
                        it.y < bestY - 5 && it.y > bestY - 150
                    );
                    const rowYs = Array.from(new Set(groupByY(tableItems, 4).map(r => r.y))).sort((a, b) => b - a);
                    const rowGaps = rowYs.slice(0, -1).map((y, i) => y - rowYs[i + 1]);
                    rowGaps.sort((a, b) => a - b);
                    const medianRowGap = rowGaps.length > 0 ? rowGaps[Math.floor(rowGaps.length / 2)] : 10;
                    const minGapForTableBoundary = medianRowGap * 1.2; // 20% larger than typical row gap
                    if (verbose) {
                        console.log(`DEBUG: Calculated row gaps for ${firstColName}: median=${medianRowGap.toFixed(2)}px, boundary threshold=${minGapForTableBoundary.toFixed(2)}px`);
                    }

                    // STEP 1: Find the lower boundary by detecting a gap of at least one row-height
                    // This is the primary method and works regardless of summary rows or footer rules
                    // Find all items in table X range below header, sorted by Y descending
                    const allItemsBelow = items.filter(it =>
                        it.x >= tableX1 - 2 && it.x <= tableX2 + 2 &&
                        it.y < bestY - 5
                    ).sort((a, b) => b.y - a.y);

                    // Group into rows and find the first gap >= minGapForTableBoundary
                    const allRowsBelow = groupByY(allItemsBelow, 4);
                    let boundaryRowIndex = -1;
                    for (let i = 0; i < allRowsBelow.length - 1; i++) {
                        const gap = allRowsBelow[i].y - allRowsBelow[i + 1].y;
                        if (gap >= minGapForTableBoundary) {
                            boundaryRowIndex = i;
                            if (verbose) {
                                console.log(`DEBUG: Found table boundary gap of ${gap.toFixed(2)}px between y=${allRowsBelow[i].y.toFixed(2)} and y=${allRowsBelow[i + 1].y.toFixed(2)}`);
                            }
                            break;
                        }
                    }

                    if (boundaryRowIndex >= 0) {
                        // Set boundary to just below the last row before the gap
                        bodyBottomY = allRowsBelow[boundaryRowIndex].y - 5;
                        if (verbose) {
                            console.log(`DEBUG: Table ${firstColName} lower boundary set to y=${bodyBottomY.toFixed(2)} (row-height-based gap detection)`);
                        }
                    } else {
                        // No significant gap found - use next table header or conservative default
                        if (nextTableHeader) {
                            bodyBottomY = nextTableHeader.y + 5;
                            if (verbose) {
                                console.log(`DEBUG: No row-height gap found for table ${firstColName}, using next table header at y=${nextTableHeader.y.toFixed(2)} (boundary=${bodyBottomY.toFixed(2)})`);
                            }
                        } else {
                            // No next table found either - use all rows we can see
                            bodyBottomY = allRowsBelow.length > 0 ? allRowsBelow[allRowsBelow.length - 1].y - 5 : bestY - 20;
                            if (verbose) {
                                console.log(`DEBUG: No gap or next table found for table ${firstColName}, using last visible row (boundary=${bodyBottomY.toFixed(2)})`);
                            }
                        }
                    }
                    if (verbose) {
                        console.log(`DEBUG: Body Y range: ${bodyBottomY.toFixed(2)} < y < ${bodyTopY.toFixed(2)}`);
                    }
                    return { labelToX, tableX1, tableX2, bodyTopY, bodyBottomY, columnRules: bestRules, boldFont };
                }
            }
            return null;
        };
        const h = findHeader();
        if (!h) return null;
        const colOrder = tableLabels;
        const colX = colOrder.map(c => h.labelToX.get(c) ?? (c === firstColName ? h.tableX1 + 8 : h.tableX2 - 8));
        if (verbose) {
            console.log(`DEBUG: Column X positions:`, colOrder.map((c, i) => `${c}=${colX[i].toFixed(2)}`).join(', '));
        }
        // Filter items that fall within the table boundaries
        // The row-height-based boundary detection already ensures we don't include items from other tables
        const inTable = (it: Item) => {
            return it.x >= h.tableX1 - 2 && it.x <= h.tableX2 + 2 && it.y > h.bodyBottomY && it.y < h.bodyTopY;
        };
        const allTableItems = items.filter(it => it.x >= h.tableX1 - 2 && it.x <= h.tableX2 + 2);
        if (verbose) {
            console.log(`DEBUG: All ${allTableItems.length} items within table X bounds (showing Y 250-450):`);
            allTableItems.filter(it => it.y >= 250 && it.y <= 450).forEach(it => console.log(`  y=${it.y.toFixed(2)}, x=${it.x.toFixed(2)}, str="${it.str}" font=${it.fontName}`));
        }
        const bodyRows = groupByY(items.filter(inTable), 4);
        if (verbose) {
            console.log(`DEBUG: ${bodyRows.length} body rows in Y range ${h.bodyBottomY.toFixed(2)} < y < ${h.bodyTopY.toFixed(2)}:`);
            bodyRows.forEach((r, i) => console.log(`  Body row ${i}: y=${r.y.toFixed(2)}, items: ${r.items.map(it => `"${it.str}"`).join(', ')}`));
        }
        // Find summary row: look for bold rows WITHIN the table body (not below it)
        // Summary rows are the last row of the table, still within the body boundaries
        // We look for rows with bold text, preferring rows that contain the table name
        const candidateSummaryRows = groupByY(items.filter(inTable), 4).filter(r =>
            r.items.some(it => it.fontName === h.boldFont)
        );
        if (verbose) {
            console.log(`DEBUG: Found ${candidateSummaryRows.length} candidate summary rows for ${firstColName}:`);
            candidateSummaryRows.forEach((r, i) => console.log(`  Candidate ${i}: y=${r.y.toFixed(2)}, items: ${r.items.map(it => `"${it.str}" (${it.fontName})`).join(', ')}`));
        }
        const summaryRow = candidateSummaryRows.sort((a, b) => {
            // Prefer rows that contain the table name (highest priority)
            const aHasName = a.items.some(it => it.str.toLowerCase().includes(firstColName.toLowerCase()) && it.fontName === h.boldFont);
            const bHasName = b.items.some(it => it.str.toLowerCase().includes(firstColName.toLowerCase()) && it.fontName === h.boldFont);
            if (aHasName !== bHasName) return bHasName ? 1 : -1;

            // Exclude rows that look like table headers (have underline rules below them)
            // Summary rows typically don't have underlines below them
            const aHasUnderlineBelow = rules.some(rule => Math.abs(rule.y - a.y) < 3 && rule.y < a.y);
            const bHasUnderlineBelow = rules.some(rule => Math.abs(rule.y - b.y) < 3 && rule.y < b.y);
            if (aHasUnderlineBelow !== bHasUnderlineBelow) return aHasUnderlineBelow ? 1 : -1;

            // Prefer rows closer to the body end (higher Y value in PDF coords = lower on screen)
            // This helps select the summary immediately below the last data row
            if (Math.abs(a.y - b.y) > 5) return b.y - a.y;

            // If both have or don't have the name, prefer rows with more bold items (more likely to be summary)
            const aBoldCount = a.items.filter(it => it.fontName === h.boldFont).length;
            const bBoldCount = b.items.filter(it => it.fontName === h.boldFont).length;
            return bBoldCount - aBoldCount;
        })[0] || null;
        if (verbose && summaryRow) {
            console.log(`DEBUG: Selected summary row at y=${summaryRow.y.toFixed(2)} for ${firstColName}`);
        }
        const mapRow = (r: Row): string[] => {
            const cells = new Array(colOrder.length).fill('');
            for (const it of r.items) {
                const t = it.str.trim();
                if (!t) continue; // Skip empty/whitespace-only items
                // Find the closest column by X position
                let bestIdx = 0; let bestDist = Infinity;
                for (let ci = 0; ci < colOrder.length; ci++) {
                    const d = Math.abs(it.x - colX[ci]!);
                    if (d < bestDist) { bestDist = d; bestIdx = ci; }
                }
                // Append to the cell (handles multi-word text in same column)
                cells[bestIdx] = cells[bestIdx] ? `${cells[bestIdx]} ${t}` : t;
            }
            return cells;
        };
        return { colOrder, bodyRows, summaryRow, mapRow };
    };

    // Helper to format a table
    const formatTable = (result: any, summaryLabel: string) => {
        const { colOrder, bodyRows, summaryRow, mapRow } = result;
        const headerLine = colOrder.join(joiner);
        const headerSeparator = '='.repeat(headerLine.length);
        const footerSeparator = '-'.repeat(headerLine.length);
        out.push(headerLine);
        out.push(headerSeparator);

        // Filter out the summary row from body rows to avoid duplication
        // The summary row will be added separately after the footer separator
        const dataRows = summaryRow
            ? bodyRows.filter((r: Row) => r.y !== summaryRow.y)
            : bodyRows;

        for (const r of dataRows) out.push(mapRow(r).join(joiner));
        out.push(footerSeparator);
        if (summaryRow) {
            const cells = mapRow(summaryRow);
            // If the first cell (label column) is empty, add a synthetic "Total" label
            // This handles cases where summary rows only have numeric values without labels
            if (!cells[0] || !cells[0].trim()) {
                cells[0] = `Total ${summaryLabel}`;
            }
            // Keep the actual summary row text (e.g., "Gross Earnings", "Total Direct Deposits")
            // instead of overriding with just the table name
            out.push(cells.join(joiner));
        }
        out.push(''); // Empty line after table
    };

    for (const { items, rules } of pages) {
        // Extract metadata section first (Earnings Statement header with employee/pay info)
        const metadataText = extractMetadataSection(items);
        if (metadataText) {
            out.push(metadataText);
            out.push(''); // Empty line after metadata
        }

        // Discover all tables on the page
        const discoveredTables = discoverTables(items, rules);
        if (verbose) {
            console.log(`DEBUG: Discovered ${discoveredTables.length} tables on page`);
        }

        // Extract each discovered table
        for (const tableSpec of discoveredTables) {
            const table = findTableOnPage(items, rules, tableSpec.labels, tableSpec.firstCol, tableSpec.minLabels, { x1: tableSpec.x1, x2: tableSpec.x2 }, tableContentBoundaryTolerance);
            if (table) {
                // Use the first column name for the summary label (may be prefixed with "Total" or "Gross")
                const summaryLabel = tableSpec.firstCol;
                formatTable(table, summaryLabel);
            }
        }

        // Extract Time Off table (has different structure: multi-line headers, no summary row)
        const timeOffRows = extractTimeOffTable(items, rules);
        if (timeOffRows.length > 0) {
            const headers = ['Time Off', 'Available to Use', 'Plan Year Used'];
            const headerLine = headers.join(joiner);
            const headerSeparator = '='.repeat(headerLine.length);
            const footerSeparator = '-'.repeat(headerLine.length);
            out.push(headerLine);
            out.push(headerSeparator);
            for (const row of timeOffRows) {
                out.push(headers.map(h => (row[h] || '').trim()).join(joiner));
            }
            out.push(footerSeparator);
            out.push(''); // Empty line after table
        }

        break;
    }

    return out.join('\n');
}

/**
 * Process pagesDetailed structure from raw_pdf JSON through table parsing logic
 * This allows test fixtures to be processed with the same table formatting as live PDFs
 * @param pagesDetailed - Array of page objects from raw_pdf JSON extraction
 * @returns Formatted text with tables and metadata
 */
/**
 * Pads table columns to align pipe separators vertically for better readability
 * Numbers are right-aligned within their columns for decimal alignment
 * @param text - Unpadded table text with pipe separators
 * @returns Text with padded columns
 */
function padTableColumns(text: string): string {
    const lines = text.split('\n');
    const paddedLines: string[] = [];
    let i = 0;

    while (i < lines.length) {
        const line = lines[i];
        const isSeparator = /^[=\-]+$/.test(line.trim());
        const hasPipes = line.includes(' | ');

        if (hasPipes) {
            // Collect all rows for this logical table (may span multiple separators)
            const tableStructure: Array<{ type: 'row' | 'sep', content: string, sepChar?: string }> = [];

            // Check if there's a footer separator before this block
            if (i > 0 && /^[=\-]+$/.test(lines[i - 1].trim())) {
                tableStructure.push({ type: 'sep', content: lines[i - 1], sepChar: lines[i - 1].trim()[0] });
                paddedLines.pop(); // Remove the separator we just added
            }

            // Collect all consecutive pipe-delimited lines and separators
            while (i < lines.length) {
                if (lines[i].includes(' | ')) {
                    tableStructure.push({ type: 'row', content: lines[i] });
                    i++;
                } else if (/^[=\-]+$/.test(lines[i].trim())) {
                    tableStructure.push({ type: 'sep', content: lines[i], sepChar: lines[i].trim()[0] });
                    i++;
                    // After a separator, check if there are more pipe rows (footer rows)
                    // If not, we're done with this table
                    if (i >= lines.length || !lines[i].includes(' | ')) {
                        break;
                    }
                } else {
                    break;  // End of table
                }
            }

            // Extract just the rows for padding
            const allRows = tableStructure.filter(item => item.type === 'row').map(item => item.content);
            const paddedRows = padBlock(allRows);

            // Find maximum width
            const maxWidth = Math.max(...paddedRows.map(line => line.length));

            // Pad all rows to same width
            const uniformRows = paddedRows.map(line => {
                const currentLen = line.length;
                return currentLen < maxWidth ? line + ' '.repeat(maxWidth - currentLen) : line;
            });

            // Reconstruct the table with properly sized separators
            let rowIndex = 0;
            for (const item of tableStructure) {
                if (item.type === 'row') {
                    paddedLines.push(uniformRows[rowIndex++]);
                } else if (item.type === 'sep' && item.sepChar) {
                    paddedLines.push(item.sepChar.repeat(maxWidth));
                }
            }
        } else {
            // Non-table line
            paddedLines.push(line);
            i++;
        }
    }

    return paddedLines.join('\n');
}

/**
 * Checks if a string represents a numeric value
 */
function isNumeric(str: string): boolean {
    const trimmed = str.trim();
    // Match: optional minus, optional dollar sign, digits with optional commas and decimal
    return /^-?\$?[\d,]+(\.\d+)?$/.test(trimmed);
}

/**
 * Pads a block of pipe-delimited lines to align columns
 * @param lines - Array of pipe-delimited lines
 * @returns Array of padded lines
 */
function padBlock(lines: string[]): string[] {
    if (lines.length === 0) return lines;

    // Split each line into columns
    const rows = lines.map(line => line.split(' | '));

    // Find the maximum number of columns
    const maxCols = Math.max(...rows.map(row => row.length));

    // Calculate max width for each column
    const columnWidths: number[] = new Array(maxCols).fill(0);
    for (const row of rows) {
        for (let col = 0; col < row.length; col++) {
            const cellWidth = row[col].length;
            if (cellWidth > columnWidths[col]) {
                columnWidths[col] = cellWidth;
            }
        }
    }

    // Determine if each column should be right-aligned (numeric)
    const isNumericColumn: boolean[] = new Array(maxCols).fill(false);
    for (let col = 0; col < maxCols; col++) {
        let numericCount = 0;
        let totalCount = 0;

        for (const row of rows) {
            if (col < row.length && row[col].trim().length > 0) {
                totalCount++;
                if (isNumeric(row[col])) {
                    numericCount++;
                }
            }
        }

        // If more than 50% of non-empty cells are numeric, right-align the column
        isNumericColumn[col] = totalCount > 0 && numericCount / totalCount > 0.5;
    }

    // Pad each row
    return rows.map(row => {
        const paddedCells = row.map((cell, col) => {
            const width = columnWidths[col];

            // Right-align numeric columns, left-align text columns
            if (isNumericColumn[col]) {
                return cell.padStart(width, ' ');
            } else {
                return cell.padEnd(width, ' ');
            }
        });
        return paddedCells.join(' | ');
    });
}

export function processRawPdfPages(pagesDetailed: Array<any>, verbose?: boolean, tableContentBoundaryTolerance: number = 5, padColumns: boolean = false): string {
    // The pagesDetailed structure from raw_pdf includes all the data needed for table processing
    // We just need to call the same internal logic that extractTextWithoutHorizontalLines uses

    // Import the internal function types
    type Item = { x: number; y: number; str: string; fontName?: string };
    type Rule = { y: number; x1: number; x2: number };

    // Transform pagesDetailed into the format expected by table processing
    const pages: Array<{ items: Item[]; rules: Rule[] }> = pagesDetailed.map(page => {
        const allItems: Item[] = (page.textItems || []).map((ti: any) => ({
            x: ti.x ?? 0,
            y: ti.y ?? 0,
            str: ti.str ?? '',
            fontName: ti.fontName
        }));

        // Filter out items above "Non Negotiable" marker if present
        const nonNegMarker = allItems.find(it => it.str.toLowerCase().includes('non negotiable'));
        const contentStartY = nonNegMarker ? nonNegMarker.y - 10 : 0;
        const items = nonNegMarker ? allItems.filter(it => it.y < contentStartY) : allItems;

        const rules: Rule[] = (page.horizontalRules || []).map((r: any) => ({
            y: r.y ?? 0,
            x1: r.x1 ?? 0,
            x2: r.x2 ?? 0
        }));

        return { items, rules };
    });

    // Delegate to shared table formatting function
    const output = formatPagesWithTables(pages, verbose, tableContentBoundaryTolerance);

    // Apply column padding if requested
    return padColumns ? padTableColumns(output) : output;
}

// Placeholder structured parse function (not implemented yet)
export async function parsePaystub(filePath: string, opts?: { horizontalLines?: boolean; rawText?: boolean; verbose?: boolean }): Promise<PaystubData> {
    const rawText = await loadPdfContent(filePath, opts);
    void rawText;
    throw new Error('Paystub parsing not yet implemented');
}

async function extractTextRaw(dataBuffer: Buffer, pdfParse: any): Promise<string> {
    return suppressPdfJsWarnings(async () => {
        // Default pdf-parse output (no custom grouping or markers)
        const ParserCtor = pdfParse; // already normalized to the class in loadPdfContent
        const standardFontDataUrl = resolveStandardFontDataUrl();
        const parser = new ParserCtor(new Uint8Array(dataBuffer), { standardFontDataUrl });
        const data = await parser.getText();
        await parser.destroy?.();
        return data.text;
    });
}

/**
 * Extracts text from a PDF and detects horizontal lines,
 * inserting line markers at the appropriate vertical positions in the text output.
 * @param dataBuffer - PDF file buffer
 * @param pdfParse - pdf-parse function
 * @returns Text with horizontal line markers inserted
 */
async function extractTextWithHorizontalLineMarkers(dataBuffer: Buffer, pdfParse: any): Promise<string> {
    return suppressPdfJsWarnings(async () => {
        // We need to access the internal pdfjs document, so we construct a parser instance
        const PDFParseCtor = pdfParse.PDFParse || pdfParse.default || pdfParse;
        const standardFontDataUrl = resolveStandardFontDataUrl();
        const parser = new PDFParseCtor(new Uint8Array(dataBuffer), { standardFontDataUrl });

        // Load the document via PDFParse's internal method
        const doc = await (parser as any).load();

        const numPages = doc.numPages;
        const allPagesText: string[] = [];

        for (let pageNum = 1; pageNum <= numPages; pageNum++) {
            const page = await doc.getPage(pageNum);

            // Extract text content with positions
            const textContent = await page.getTextContent();

            // Get operator list to detect drawing operations (lines/paths)
            const operatorList = await page.getOperatorList();

            // Detect horizontal lines from the operator list
            const horizontalLines = detectHorizontalLines(operatorList, page);

            // Build text with line markers inserted at appropriate Y positions
            const pageText = buildTextWithLineMarkers(textContent, horizontalLines);
            allPagesText.push(pageText);

            page.cleanup();
        }

        parser.destroy();
        return allPagesText.join('\n\n[═══ PAGE BREAK ═══]\n\n');
    });
}

/**
 * Detects horizontal lines from PDF operator list by analyzing drawing commands
 * @param operatorList - PDF page operator list
 * @param page - PDF page object for viewport/transform info
 * @returns Array of Y positions where horizontal lines are drawn
 */
function detectHorizontalLines(operatorList: any, page: any): number[] {
    const horizontalLines: number[] = [];
    const ops = operatorList.fnArray;
    const args = operatorList.argsArray;



    let currentX = 0;
    let currentY = 0;

    // Scan for rectangle operators with args matching: [x, y, width, height]
    // where height is very small (thin horizontal line)
    for (let i = 0; i < ops.length; i++) {
        const opArgs = args[i] || [];

        // Look for 4-arg operations that look like rectangles
        if (opArgs.length === 4) {
            const x = opArgs[0];
            const y = opArgs[1];
            const width = opArgs[2];
            const height = opArgs[3];

            // Detect horizontal rectangles (very short height, significant width)
            if (typeof x === 'number' && typeof y === 'number' &&
                typeof width === 'number' && typeof height === 'number') {

                if (Math.abs(height) < 5 && Math.abs(width) > 50) {
                    horizontalLines.push(y);
                    if (Math.abs(height) > 0.1) {
                        horizontalLines.push(y + height);
                    }
                }
            }
        }

        // Look for lineTo-style 2-arg operations (moveTo then lineTo patterns)
        if (opArgs.length === 2 && typeof opArgs[0] === 'number' && typeof opArgs[1] === 'number') {
            const x2 = opArgs[0];
            const y2 = opArgs[1];

            // Check if this is a horizontal line (same Y, different X)
            if (currentX !== 0 && Math.abs(currentY - y2) < 1 && Math.abs(currentX - x2) > 50) {
                horizontalLines.push(currentY);
            }

            currentX = x2;
            currentY = y2;
        }
    }

    // Sort lines by Y position and remove duplicates (within 2 pixels)
    const uniqueLines = horizontalLines.sort((a, b) => b - a); // descending (PDF coords)
    const filtered: number[] = [];
    for (const y of uniqueLines) {
        if (filtered.length === 0 || Math.abs(filtered[filtered.length - 1] - y) > 2) {
            filtered.push(y);
        }
    }

    return filtered;
}

/**
 * Detect horizontal rules with X ranges (x1..x2) to infer table widths.
 */
function detectHorizontalRulesWithRanges(operatorList: any): Array<{ y: number; x1: number; x2: number }> {
    const rules: Array<{ y: number; x1: number; x2: number }> = [];
    const ops = operatorList.fnArray;
    const args = operatorList.argsArray;

    let prevX: number | null = null;
    let prevY: number | null = null;

    for (let i = 0; i < ops.length; i++) {
        const opArgs = args[i] || [];

        // Rectangle-like operators: [x, y, w, h]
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

        // Line segment between previous point and current point (horizontal)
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

    // Sort and dedupe nearby rules by Y and X range
    rules.sort((a, b) => b.y - a.y || a.x1 - b.x1);
    const deduped: Array<{ y: number; x1: number; x2: number }> = [];
    for (const r of rules) {
        const last = deduped[deduped.length - 1];
        if (!last || Math.abs(last.y - r.y) > 2 || Math.abs(last.x1 - r.x1) > 2 || Math.abs(last.x2 - r.x2) > 2) {
            deduped.push(r);
        }
    }
    return deduped;
}

/**
 * Builds text output with horizontal line markers inserted at detected line positions
 * @param textContent - PDF text content with item positions
 * @param horizontalLines - Detected horizontal line Y positions (sorted descending)
 * @returns Text with line markers
 */
function buildTextWithLineMarkers(textContent: any, horizontalLines: number[]): string {
    const horizontalLineMarker = '[═══ HORIZONTAL LINE ═══]';
    if (!textContent?.items?.length) {
        return '';
    }

    // Group text items by Y position (lines)
    const lines: Array<{ y: number; items: any[] }> = [];
    let currentLineY = -1;
    let currentLineItems: any[] = [];

    for (const item of textContent.items) {
        const itemY = item.transform[5]; // Y position in transform matrix
        if (Math.abs(itemY - currentLineY) > 2) {
            if (currentLineItems.length > 0) {
                lines.push({ y: currentLineY, items: currentLineItems });
            }
            currentLineItems = [item];
            currentLineY = itemY;
        } else {
            currentLineItems.push(item);
        }
    }
    if (currentLineItems.length > 0) {
        lines.push({ y: currentLineY, items: currentLineItems });
    }

    // Sort lines by Y position descending (PDF coordinates go bottom-up)
    lines.sort((a, b) => b.y - a.y);

    // Build output with line markers inserted
    const output: string[] = [];
    let lineIdx = 0;
    let hrLineIdx = 0;

    while (lineIdx < lines.length || hrLineIdx < horizontalLines.length) {
        // Check if we should insert a horizontal line marker
        if (hrLineIdx < horizontalLines.length) {
            const hrY = horizontalLines[hrLineIdx];
            if (lineIdx >= lines.length || hrY > lines[lineIdx].y) {
                output.push(horizontalLineMarker);
                hrLineIdx++;
                continue;
            }
        }

        // Insert text line, grouping items by X position (columns)
        if (lineIdx < lines.length) {
            const line = lines[lineIdx];
            // Group items into columns by X position
            const xThreshold = 40; // minimum distance between columns
            const sortedItems = [...line.items].sort((a, b) => a.transform[4] - b.transform[4]);
            const columns: Array<any[]> = [];
            let currentColX = null;
            let currentCol: any[] = [];
            for (const item of sortedItems) {
                const itemX = item.transform[4];
                if (currentColX === null || Math.abs(itemX - currentColX) > xThreshold) {
                    if (currentCol.length > 0) {
                        columns.push(currentCol);
                    }
                    currentCol = [item];
                    currentColX = itemX;
                } else {
                    currentCol.push(item);
                }
            }
            if (currentCol.length > 0) {
                columns.push(currentCol);
            }
            // Output columns separated by tab, so side-by-side tables are not intermingled
            const lineText = columns.map(col => col.map(item => item.str).join(' | ')).join('\t');
            if (lineText.trim()) {
                output.push(lineText);
            }
            lineIdx++;
        }
    }
    return output.join('\n');
}

function resolveStandardFontDataUrl(): string {
    try {
        const pkgPath = require.resolve('pdfjs-dist/package.json');
        const dir = join(dirname(pkgPath), 'standard_fonts');
        return dir.endsWith('/') ? dir : dir + '/';
    } catch {
        return '';
    }
}

function suppressPdfJsWarnings<T>(fn: () => Promise<T>): Promise<T> {
    const originalWarn = console.warn;
    // Some environments forward pdf.js warnings via console.error
    const originalError = console.error;
    const shouldSuppress = (msg: unknown) => {
        const s = typeof msg === 'string' ? msg : (msg instanceof Error ? msg.message : String(msg));
        return /standardFontDataUrl/.test(s) || /Please use the `legacy` build/.test(s);
    };
    console.warn = (...args: any[]) => {
        if (args.length && shouldSuppress(args[0])) return;
        originalWarn(...args);
    };
    console.error = (...args: any[]) => {
        if (args.length && shouldSuppress(args[0])) return;
        originalError(...args);
    };
    return fn().finally(() => {
        console.warn = originalWarn;
        console.error = originalError;
    });
}


/**
 * Paystub data structure
 */
export interface PaystubData {
    employee: {
        name: string;
        employeeId?: string;
        department?: string;
    };
    payPeriod: {
        startDate: string;
        endDate: string;
        payDate: string;
    };
    earnings: {
        regularPay: number;
        overtime?: number;
        bonus?: number;
        grossPay: number;
    };
    deductions: Array<{
        type: string;
        description: string;
        amount: number;
    }>;
    netPay: number;
    metadata: {
        fileName: string;
        parsedAt: Date;
        warnings: string[];
    };
}
