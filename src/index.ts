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
}

interface PiiScrubbingMapping {
    sourceValue: string;
    scrubbedValue: string;
    fieldLabel?: string; // Optional field label for context-aware replacement
    excelTableContext?: string; // Which table in Excel this mapping came from (Earnings, TimeOff, Taxes, Deductions)
}

interface PiiScrubbingData {
    paystubFile: string;
    mappings: PiiScrubbingMapping[];
}

/**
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

    // Helper function to add a mapping
    const addMapping = (source: string, scrubbed: string, fieldLabel?: string, excelTableContext?: string) => {
        // Include field label in the key to allow same value with different labels in different contexts
        // This is critical because the same value (e.g., "4,980.96") can appear in multiple places:
        // - As "Net Pay" in the Earnings Statement (label-value pair)
        // - In the "Direct Deposits" table Amount column (table with label in first column)
        // - In the "Total Direct Deposits" row
        // By including the field label and table context, we create separate mappings for each context,
        // enabling context-aware replacement during scrubbing
        const mappingKey = `${source}::${scrubbed}::${fieldLabel || ''}::${excelTableContext || ''}`;
        if (!seenMappings.has(mappingKey)) {
            seenMappings.add(mappingKey);
            mappings.push({ sourceValue: source, scrubbedValue: scrubbed, fieldLabel, excelTableContext });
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

        // Scan for table headers to determine which columns belong to which table
        for (let col = 0; col <= 12; col++) {
            const cell = worksheet[XLSX.utils.encode_cell({ r: row, c: col })];
            if (cell && cell.v && typeof cell.v === 'string') {
                const cellValue = String(cell.v).trim();

                // When we find a table header, assign that table to this and nearby columns
                // in the PERSISTENT map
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
                    // Look for a field label adjacent to this specific value (check columns to the left)
                    // This handles two table formats:
                    // 1. Earnings Statement: label-value pairs (label immediately left of value)
                    //    Row 140: Col J="Net Pay", Col K="4,980.96" -> label="Net Pay"
                    // 2. Other tables: label in first column, values in subsequent columns
                    //    Row 126: Col G="BANK OF AMERICA", Col K="4,980.96" -> label="C" (Type column)
                    // The offset search (1-3 columns left) finds the nearest text label
                    let cellFieldLabel = rowFieldLabel;
                    for (let labelOffset = 1; labelOffset <= 3; labelOffset++) {
                        const labelCol = col - labelOffset;
                        if (labelCol >= 0) {
                            const adjacentCell = worksheet[XLSX.utils.encode_cell({ r: row, c: labelCol })];
                            if (adjacentCell && adjacentCell.v && typeof adjacentCell.v === 'string') {
                                const adjacentValue = String(adjacentCell.v).trim();
                                // If adjacent cell contains text (not just numbers), use it as the field label
                                if (/[a-zA-Z]/.test(adjacentValue) && !adjacentValue.match(/^\d+(\.\d+)?$/)) {
                                    cellFieldLabel = adjacentValue;
                                    break;
                                }
                            }
                        }
                    }

                    // Get the table context for this specific column from the persistent map
                    const cellTableContext = persistentColumnTableMap.get(col) || currentExcelTableContext || '';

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

                    // Add the base mapping with field label and Excel table context
                    addMapping(sourceValue, scrubbedValue, cellFieldLabel, cellTableContext);

                    // Check if this looks like an Excel date serial number (5-digit number)
                    if (/^\d{5}$/.test(sourceValue) && /^\d{5}$/.test(scrubbedValue)) {
                        const sourceDate = excelDateToJSDate(Number(sourceValue));
                        const scrubbedDate = excelDateToJSDate(Number(scrubbedValue));

                        if (sourceDate && scrubbedDate) {
                            // Format as "Month Day, Year" (e.g., "August 1, 2025")
                            const sourceFormatted = formatDate(sourceDate);
                            const scrubbedFormatted = formatDate(scrubbedDate);
                            addMapping(sourceFormatted, scrubbedFormatted, cellFieldLabel, cellTableContext);
                        }
                    }

                    // Check if this is a number that might need comma formatting
                    const sourceNum = parseFloat(sourceValue);
                    const scrubbedNum = parseFloat(scrubbedValue);
                    if (!isNaN(sourceNum) && !isNaN(scrubbedNum)) {
                        // Add comma-formatted version for numbers >= 1000
                        if (Math.abs(sourceNum) >= 1000 || Math.abs(scrubbedNum) >= 1000) {
                            const sourceCommad = formatNumberWithCommas(sourceNum);
                            const scrubbedCommad = formatNumberWithCommas(scrubbedNum);
                            if (sourceCommad !== sourceValue) {
                                addMapping(sourceCommad, scrubbedCommad, cellFieldLabel, cellTableContext);
                            }
                        }

                        // Add currency-formatted version ($)
                        const sourceCurrency = `$${formatNumberWithCommas(sourceNum)}`;
                        const scrubbedCurrency = `$${formatNumberWithCommas(scrubbedNum)}`;
                        addMapping(sourceCurrency, scrubbedCurrency, cellFieldLabel, cellTableContext);
                    }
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
        // Remove empty/whitespace-only items from textItems/items arrays (reduces noise)
        for (const arrayKey of ['textItems', 'items']) {
            if (obj[arrayKey] && Array.isArray(obj[arrayKey])) {
                const originalLength = obj[arrayKey].length;
                obj[arrayKey] = obj[arrayKey].filter((item: any) => {
                    if (item && typeof item === 'object' && typeof item.str === 'string') {
                        const str = item.str;
                        // Keep items that have non-whitespace content
                        return str.trim().length > 0;
                    }
                    return true; // Keep non-string items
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
    if (!options.testFixturesScrubPiiTarget || options.testFixturesScrubPiiTarget.length === 0) {
        throw new Error('--test:fixtures:scrub_pii_target is required when using --test:fixtures:scrub_pii');
    }

    if (options.verbose) {
        console.log('\n=== PII Scrubbing Mode ===');
        console.log(`Source Excel: ${options.testFixturesScrubPiiSource}`);
        console.log(`Paystub: ${options.testFixturesScrubPiiPaystub}`);
        console.log(`Target files: ${options.testFixturesScrubPiiTarget.join(', ')}`);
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
            const tableInfo = m.excelTableContext ? ` (${m.excelTableContext} table)` : '';
            console.log(`  "${m.sourceValue}" => "${m.scrubbedValue}"${fieldInfo}${tableInfo}`);
        });
    }

    // Apply mappings to each target file
    for (const targetFile of options.testFixturesScrubPiiTarget) {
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
                    if (options.verbose) {
                        console.log(`  Replaced ${matches.length}x: "${mapping.sourceValue}" => "${mapping.scrubbedValue}"`);
                    }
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

    console.log('\n=== PII Scrubbing Complete ===');
}

/**
 * Recursively scrub PII from JSON object, only replacing text in "str" and "text" properties
 * Uses field-label-aware replacement with table context tracking
 * 
 * Context-Aware Replacement Strategy:
 * - Tracks the current field label by monitoring "str" values as we traverse the JSON
 * - When a value is encountered, it's only replaced if:
 *   1. A mapping exists for that source=>scrubbed value pair, AND
 *   2. The mapping's field label matches the current field label context
 * 
 * Field Label Tracking:
 * - Updates currentFieldLabel when encountering non-numeric text values
 * - Excludes formatted numbers (e.g., "4,980.96"), currency ("$123.00"), percentages from being labels
 * - This prevents values from being mistaken as labels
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
 * @param prevFieldLabel - Field label from parent/previous sibling for context
 * @param tableContext - Current table name (e.g., "TimeOff", "Earnings") for multi-table fields
 * @returns Number of replacements made
 */
function scrubJsonObject(obj: any, mappings: PiiScrubbingMapping[], verbose: boolean, context: string[] = [], prevFieldLabel?: string, tableContext?: string): number {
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

                    // Detect table section headers
                    if (str === 'Time Off' || str.includes('Available') || str.includes('Plan Year')) {
                        currentTableContext = 'TimeOff';
                    } else if (str === 'Earnings' || str === 'Rate' || str === 'Hours') {
                        currentTableContext = 'Earnings';
                    } else if (str === 'Deductions') {
                        currentTableContext = 'Deductions';
                    } else if (str === 'Taxes') {
                        currentTableContext = 'Taxes';
                    }

                    // If this item is a field label (not a number), update lastFieldLabel
                    // CRITICAL: Must exclude all numeric formats to prevent values from being treated as labels
                    // See detailed explanation in object processing section above
                    if (str && !str.match(/^[\d,.$%-]+$/) && !str.match(/^\d+\/\d+\/\d+$/)) {
                        lastFieldLabel = str;
                    }
                }
                replacementCount += scrubJsonObject(item, mappings, verbose, context, lastFieldLabel, currentTableContext);
            }
        }
    } else if (typeof obj === 'object' && obj !== null) {
        let currentFieldLabel = prevFieldLabel;
        let currentTableContext = tableContext;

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
                    }

                    // If this is a field label (not a number), update currentFieldLabel
                    // CRITICAL: Must exclude all numeric formats to prevent values from being treated as labels
                    // The regex /^[\d,.$%-]+$/ matches:
                    // - Plain numbers: "123", "123.45"
                    // - Formatted numbers: "1,234.56", "9,560.00"
                    // - Currency: "$123.45", "-$45.00"
                    // - Percentages: "12.5%"
                    // Without this, "4,980.96" would be treated as a label, breaking context matching
                    if (!trimmedValue.match(/^[\d,.$%-]+$/) && !trimmedValue.match(/^\d+\/\d+\/\d+$/)) {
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
                    for (const mapping of mappings) {
                        // Skip if this mapping was already handled specially for text blocks
                        if (speciallyHandledMappings.has(mapping)) {
                            continue;
                        }

                        const regex = new RegExp(escapeRegExp(mapping.sourceValue), 'g');
                        const matches = newValue.match(regex);
                        if (matches) {
                            let shouldReplace = true;
                            // Only apply mapping if fieldLabel matches
                            if (mapping.fieldLabel && mapping.fieldLabel.trim()) {
                                // For fields that appear in multiple tables (like SICK), use Excel table context
                                // The mapping already knows which table it came from in the Excel file
                                if (mapping.excelTableContext && currentTableContext) {
                                    // Only apply if Excel table context matches JSON table context
                                    if (mapping.excelTableContext !== currentTableContext) {
                                        shouldReplace = false;
                                        if (verbose) {
                                            console.log(`  [DEBUG] Skipped mapping (table mismatch): mapping.fieldLabel="${mapping.fieldLabel}" excelTable="${mapping.excelTableContext}" jsonTable="${currentTableContext}" currentFieldLabel="${currentFieldLabel}" value="${value}" mapping="${mapping.sourceValue}"=>"${mapping.scrubbedValue}"`);
                                        }
                                    }
                                } else if (!currentFieldLabel || mapping.fieldLabel.trim().toLowerCase() !== currentFieldLabel.trim().toLowerCase()) {
                                    // Mapping has a field label - only apply if current context matches
                                    // EXCEPTION: For small standalone values (< 100 chars) that match exactly, apply anyway
                                    // This handles cases like "PO BOX 121270" appearing as standalone str values
                                    if (trimmedValue.length < 100 && trimmedValue === mapping.sourceValue) {
                                        // Allow replacement for exact matches of short standalone values
                                        shouldReplace = true;
                                        if (verbose) {
                                            console.log(`  [DEBUG] Allowing standalone exact match: mapping.fieldLabel="${mapping.fieldLabel}" currentFieldLabel="${currentFieldLabel}" value="${trimmedValue}" mapping="${mapping.sourceValue}"=>"${mapping.scrubbedValue}"`);
                                        }
                                    } else {
                                        shouldReplace = false;
                                        if (verbose) {
                                            console.log(`  [DEBUG] Skipped mapping: mapping.fieldLabel="${mapping.fieldLabel}" currentFieldLabel="${currentFieldLabel}" tableContext="${currentTableContext || '(none)'}" value="${value}" mapping="${mapping.sourceValue}"=>"${mapping.scrubbedValue}"`);
                                        }
                                    }
                                } else if (verbose) {
                                    console.log(`  [DEBUG] Field label match: mapping.fieldLabel="${mapping.fieldLabel}" currentFieldLabel="${currentFieldLabel}" tableContext="${currentTableContext || '(none)'}" value="${value}" mapping="${mapping.sourceValue}"=>"${mapping.scrubbedValue}"`);
                                }
                            }
                            if (shouldReplace) {
                                newValue = newValue.replace(regex, mapping.scrubbedValue);
                                replacementCount += matches.length;
                                if (verbose) {
                                    const labelInfo = mapping.fieldLabel ? ` [field: ${mapping.fieldLabel}]` : '';
                                    const excelTableInfo = mapping.excelTableContext ? ` [Excel: ${mapping.excelTableContext}]` : '';
                                    const jsonTableInfo = currentTableContext ? ` [JSON: ${currentTableContext}]` : '';
                                    console.log(`  Replaced ${matches.length}x in \"${key}\": \"${mapping.sourceValue}\" => \"${mapping.scrubbedValue}\"${labelInfo}${excelTableInfo}${jsonTableInfo}`);
                                }
                            }
                        }
                    }
                    obj[key] = newValue;
                } else if (typeof value === 'object' && value !== null) {
                    replacementCount += scrubJsonObject(value, mappings, verbose, context, currentFieldLabel, currentTableContext);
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
                    // eslint-disable-next-line @typescript-eslint/no-var-requires
                    const pdfMod: any = require('pdf-parse');
                    // Ensure pdf.js has access to its bundled standard fonts in Node for all code paths
                    let standardFontDataUrl = '';
                    try {
                        const pkgPath = require.resolve('pdfjs-dist/package.json');
                        const dir = join(dirname(pkgPath), 'standard_fonts');
                        standardFontDataUrl = dir.endsWith('/') ? dir : dir + '/';
                    } catch { }
                    // Try to set GlobalWorkerOptions on both modern and legacy builds
                    try {
                        const modern = require('pdfjs-dist/build/pdf.js');
                        if (modern?.GlobalWorkerOptions) modern.GlobalWorkerOptions.standardFontDataUrl = standardFontDataUrl;
                    } catch { }
                    try {
                        const legacy = require('pdfjs-dist/legacy/build/pdf.js');
                        if (legacy?.GlobalWorkerOptions) legacy.GlobalWorkerOptions.standardFontDataUrl = standardFontDataUrl;
                    } catch { }
                    let fullObj: any;
                    // Temporarily suppress noisy pdf.js warnings about standardFontDataUrl
                    const originalWarn = console.warn;
                    console.warn = (...args: unknown[]) => {
                        try {
                            const msg = args && args.length > 0 ? String(args[0]) : '';
                            if (/standardFontDataUrl|UnknownErrorException/i.test(msg)) {
                                return; // suppress
                            }
                        } catch { /* ignore */ }
                        // pass through other warnings
                        return (originalWarn as any)(...args);
                    };
                    try {
                        if (typeof pdfMod === 'function') {
                            fullObj = await pdfMod(buffer);
                            // Remove text property entirely as it's not used
                            delete fullObj.text;
                            // augment with original binary
                            fullObj.binaryBase64 = buffer.toString('base64');
                        } else if (typeof pdfMod.default === 'function') {
                            fullObj = await pdfMod.default(buffer);
                            // Remove text property entirely as it's not used
                            delete fullObj.text;
                            fullObj.binaryBase64 = buffer.toString('base64');
                        } else {
                            const Parser = pdfMod.PDFParse || pdfMod.default || pdfMod.parser || pdfMod.Parser;
                            if (!Parser) throw new Error('pdf-parse parser class not found');
                            const parser = new Parser(new Uint8Array(buffer), { standardFontDataUrl });
                            const doc = await parser.load();
                            let text = '';
                            try { text = await parser.getText(); } catch { /* ignore */ }
                            let info: any = {};
                            try { info = await parser.getInfo(); } catch { /* ignore */ }
                            const numpages = (doc as any).numPages ?? info?.numpages ?? undefined;
                            const pagesDetailed: Array<any> = [];
                            const detectHorizontalRulesWithRangesLocal = (operatorList: any): Array<{ y: number; x1: number; x2: number }> => {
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
                                const rules = detectHorizontalRulesWithRangesLocal(operatorList);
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
                                pagesDetailed.push({ number: p, width: viewport.width, height: viewport.height, textItems: items, horizontalRules: rules, styles: pageStyles });
                            }
                            // Conditionally include binaryBase64 based on flag
                            // Note: text property is omitted entirely as it's not used
                            fullObj = options.outputRawPdfIncludeBinary
                                ? { numpages, info, pagesDetailed, binaryBase64: buffer.toString('base64') }
                                : { numpages, info, pagesDetailed };
                        }
                    } finally {
                        console.warn = originalWarn;
                    }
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
        .option('--test:fixtures:simplify_json <files...>', 'Simplify JSON fixture files by removing position/style properties');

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
